// Package notes describes a release with an LLM, or with the list of its commits.
package notes // cspell:ignore userns pipefail esac

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

const fallbackEnd = "\nGenerated without LLM release notes."

// answer writes this shell word to the notes of a call.
func answer(word string) string { return `printf '%s' ` + word + ` >"$out/notes.md"` }

// fakePodman puts a podman on PATH. It writes the arguments of run number n to argv-n,
// copies the mounted notes to notes-n and runs onRun with $n and the directory $out.
func fakePodman(t *testing.T, onRun string) (dir string) {
	t.Helper()
	dir = t.TempDir()
	fake := `#!/usr/bin/env bash
set -euo pipefail
dir=$(dirname -- "$0")
case $1 in
	rm)
		printf '%s\n' "${!#}" >>"$dir/rm"
		;;
	run)
		n=1
		while [[ -e $dir/argv-$n ]]; do n=$((n + 1)); done
		printf '%s\n' "$@" >"$dir/argv-$n"
		for arg; do
			case $arg in
				*:/workspace/out) out=${arg%:/workspace/out} ;;
				*:/workspace/notes) notes=${arg%:/workspace/notes} ;;
			esac
		done
		cp -r -- "$notes" "$dir/notes-$n"
		` + onRun + `
		;;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "podman"), []byte(fake), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return dir
}

// runs returns the arguments of every call of podman run.
func runs(t *testing.T, dir string) (list [][]string) {
	t.Helper()
	for n := 1; ; n++ {
		data, err := os.ReadFile(filepath.Join(dir, "argv-"+strconv.Itoa(n)))
		if errors.Is(err, fs.ErrNotExist) {
			return list
		}
		if err != nil {
			t.Fatal(err)
		}
		list = append(list, strings.Split(strings.TrimSuffix(string(data), "\n"), "\n"))
	}
}

func readFile(t *testing.T, file string) string {
	t.Helper()
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func shorten(t *testing.T) {
	t.Helper()
	originalDelays, originalUnit := delays, timeUnit
	t.Cleanup(func() { delays, timeUnit = originalDelays, originalUnit })
	delays = []time.Duration{0, time.Millisecond, time.Millisecond, time.Millisecond}
	timeUnit = 20 * time.Second
}

// modelEnv isolates the environment and sets the three keys of the model.
func modelEnv(t *testing.T) {
	t.Helper()
	clearEnv(t)
	shorten(t)
	setEnv(t, map[string]string{"LLM_URL": "http://llm.invalid", "LLM_NAME": "model-name",
		"LLM_KEY": "llm-key-value"})
}

// releasedRepo has the release alpha-v1.9.0 and one change of alpha and beta after it.
func releasedRepo(t *testing.T) *testRepo {
	t.Helper()
	repo := newTestRepo(t)
	repo.write("alpha/README.md", "readme of alpha\n")
	repo.commit("readme")
	repo.git("tag", "alpha-v1.9.0")
	repo.change("alpha/index.js", "alpha-line", "alpha change")
	repo.change("beta/index.js", "beta-line", "beta change")
	return repo
}

// fallbackText is the text without a model for releasedRepo.
func fallbackText(repo *testRepo) string {
	hash := repo.git("log", "-1", "--format=%h", "--", "alpha")
	return "## Package\nalpha 1.10.0\n## Changes\n- " + hash + " alpha change\n" +
		fallbackEnd
}

func Test_delays(t *testing.T) {
	want := []time.Duration{0, 3 * time.Second, 9 * time.Second, 15 * time.Second}
	if !slices.Equal(delays, want) {
		t.Errorf("delays = %v, want %v", delays, want)
	}
	if timeUnit != time.Minute {
		t.Errorf("timeUnit = %v, want %v", timeUnit, time.Minute)
	}
}

// wantArgs are the arguments of a call for these directories, without the message.
func wantArgs(args []string, root, image string, first bool, extended string) []string {
	var temp string
	for _, arg := range args {
		if dir, ok := strings.CutSuffix(arg, "/out:/workspace/out"); ok {
			temp = dir
		}
	}
	want := []string{"run", "--name", args[2], "--rm", "--network=host",
		"--userns=keep-id:uid=1000,gid=1000", "--workdir", "/workspace/notes",
		"--env", "PI_MCP_CONFIG_MODE=exclusive", "--env", "GIT_CONFIG_COUNT=1",
		"--env", "GIT_CONFIG_KEY_0=safe.directory",
		"--env", "GIT_CONFIG_VALUE_0=/workspace/repo",
		"--volume", root + ":/workspace/repo",
		"--volume", temp + "/notes:/workspace/notes",
		"--volume", temp + "/out:/workspace/out",
		"--volume", temp + "/config/settings.json:/home/coder/.pi/agent/settings.json:ro",
		"--volume", temp + "/config/models.json:/home/coder/.pi/agent/models.json:ro",
		"--volume", temp + "/config/mcp.json:/home/coder/.pi/agent/mcp.json:ro"}
	if extended != "" {
		want = append(want,
			"--volume", extended+"/log.ts:/opt/notes/log.ts:ro",
			"--volume", extended+"/retry.ts:/opt/notes/retry.ts:ro")
	}
	want = append(want, image, "pi", "--mcp-config", "/home/coder/.pi/agent/mcp.json",
		"--no-session", "--no-context-files", "--append-system-prompt",
		"/workspace/notes/prompt.md")
	if extended != "" {
		want = append(want, "-e", "/opt/notes/log.ts", "-e", "/opt/notes/retry.ts")
	}
	want = append(want, "-p", "", "@package.md")
	if !first {
		want = append(want, "@changes.log")
	}
	return want
}

func TestGenerate(t *testing.T) {
	tests := []struct {
		name      string
		image     string
		first     bool
		extended  bool
		noReadme  bool
		bigChange bool
	}{
		{name: "default image"},
		{name: "image of the workflow", image: "registry.invalid/image:1"},
		{name: "first release", first: true},
		{name: "extensions", extended: true},
		{name: "no README.md", noReadme: true},
		{name: "large diff", bigChange: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			modelEnv(t)
			setEnv(t, map[string]string{"SEARCH_MCP_URL": "http://search.invalid",
				"SEARCH_MCP_KEY": "search-key-value", "FETCH_MCP_URL": "http://fetch.invalid",
				"FETCH_MCP_KEY": "fetch-key-value", "GH_TOKEN": "gh-token-value",
				"NOTES_IMAGE": tt.image})
			repo := releasedRepo(t)
			if tt.noReadme {
				repo.git("rm", "-q", "alpha/README.md")
				repo.commit("drop readme")
			}
			if tt.bigChange {
				big := strings.Repeat(strings.Repeat("x", 63)+"\n", 8000) + "end-of-big"
				repo.change("alpha/big.txt", big, "big change")
			}
			if tt.first {
				repo.git("tag", "-d", "alpha-v1.9.0")
			}
			extended := ""
			if tt.extended {
				repo.write("ext/log.ts", "")
				repo.write("ext/retry.ts", "")
				extended = filepath.Join(repo.root, "ext")
				t.Setenv("NOTES_EXTENSIONS", "ext")
			}
			podman := fakePodman(t, answer(`$' \n## Package\ntext\n\n'`))
			got, err := Generate(t.Context(), repo.root,
				alphaPackage("1.10.0", "shared-mask/*"), false)
			if err != nil || got != "## Package\ntext" {
				t.Fatalf("Generate() = %q, %v", got, err)
			}
			calls := runs(t, podman)
			if len(calls) != 1 {
				t.Fatalf("runs = %d, want 1", len(calls))
			}
			args := calls[0]
			image := "ghcr.io/megalomania428/review-pi_dev:latest"
			if tt.image != "" {
				image = tt.image
			}
			want := wantArgs(args, repo.root, image, tt.first, extended)
			at := slices.Index(args, "-p") + 1
			if at == 0 || at >= len(args) {
				t.Fatalf("no message in %q", args)
			}
			message := args[at]
			want[slices.Index(want, "-p")+1] = message
			if !slices.Equal(args, want) {
				t.Errorf("args = %q, want %q", args, want)
			}
			for _, secret := range []string{"llm-key-value", "search-key-value",
				"fetch-key-value", "gh-token-value"} {
				if strings.Contains(strings.Join(args, "\n"), secret) {
					t.Errorf("args have %s", secret)
				}
			}
			checkContext(t, repo, filepath.Join(podman, "notes-1"), message, tt.first,
				tt.noReadme)
			if tt.bigChange {
				diff := readFile(t, filepath.Join(podman, "notes-1", "changes.diff"))
				if len(diff) <= 400<<10 || !strings.Contains(diff, "+end-of-big") {
					t.Errorf("diff of %d bytes is cut", len(diff))
				}
			}
		})
	}
}

// checkContext checks the message and the files that the container reads.
func checkContext(t *testing.T, repo *testRepo, notes, message string, first,
	noReadme bool) {
	t.Helper()
	head := repo.git("rev-parse", "HEAD")
	about := readFile(t, filepath.Join(notes, "package.md"))
	parts := []string{"# File package.json", `{"version":"1.10.0"}`, "# File build.yaml",
		"image: img"}
	if !noReadme {
		parts = append(parts, "# File README.md", "readme of alpha")
	}
	words := []string{"directory alpha ", head}
	if first {
		parts = append(parts, "first release")
		words = append(words, "first release")
		for _, name := range []string{"changes.log", "changes.diff"} {
			if _, err := os.Stat(filepath.Join(notes, name)); !errors.Is(err, fs.ErrNotExist) {
				t.Errorf("%s exists: %v", name, err)
			}
		}
	} else {
		parts = append(parts, "Previous release: alpha-v1.9.0")
		words = append(words, repo.git("rev-parse", "alpha-v1.9.0^{commit}"))
		log := readFile(t, filepath.Join(notes, "changes.log"))
		if !strings.Contains(log, "alpha change") || strings.Contains(log, "beta") {
			t.Errorf("changes.log = %q", log)
		}
		diff := readFile(t, filepath.Join(notes, "changes.diff"))
		if !strings.Contains(diff, "+alpha-line") || strings.Contains(diff, "beta") {
			t.Errorf("changes.diff = %.2000q", diff)
		}
	}
	for _, part := range parts {
		if !strings.Contains(about, part) {
			t.Errorf("package.md lacks %q:\n%s", part, about)
		}
	}
	for _, word := range words {
		if !strings.Contains(message, word) {
			t.Errorf("message lacks %q: %s", word, message)
		}
	}
	if strings.Contains(message, "shared-mask") {
		t.Errorf("message has the shared masks: %s", message)
	}
}

func TestGenerate_answers(t *testing.T) {
	long := strings.Repeat("я", limit)
	tests := []struct {
		name    string
		onRun   string
		env     map[string]string
		want    string // The fallback when empty.
		runs    int
		warning string
	}{
		{name: "empty answer", onRun: answer(`$' \n '`), runs: 4},
		{name: "answer over the limit", onRun: answer(long + "я"), runs: 4},
		{name: "no file", onRun: "true", runs: 4},
		{name: "link to a file of the host",
			onRun: `printf host >"$dir/host"; ln -s "$dir/host" "$out/notes.md"`, runs: 4},
		// A later call writes good notes only if the file of an earlier one stayed.
		{name: "file of the previous call", runs: 4,
			onRun: `if [[ $n == 1 ]]; then ` + answer(`' '`) + `
			elif [[ -e $out/notes.md ]]; then ` + answer("good") + `; fi`},
		// Without the limit of the size these would be good notes after the trim.
		{name: "file over 1 MiB", runs: 4,
			onRun: `{ printf good; head -c 1048576 /dev/zero | tr '\0' ' '; } >"$out/notes.md"`},
		{name: "answer of the limit", onRun: answer(long), want: long, runs: 1},
		{name: "failure and then an answer", want: "good", runs: 2,
			onRun: `[[ $n != 1 ]] || exit 1; ` + answer("good")},
		{name: "answer of a failed container", want: "good", runs: 1,
			onRun: answer("good") + "; exit 3", warning: "warning: the container"},
		{name: "every call fails", onRun: "exit 1", runs: 4,
			warning: "warning: no LLM release notes"},
		{name: "secrets in the answer", runs: 1,
			env: map[string]string{"LLM_KEY": "outer-inner-outer",
				"SEARCH_MCP_KEY": "inner"},
			onRun: answer(`'a outer-inner-outer b inner c'`),
			want:  "a REDACTED b REDACTED c"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			modelEnv(t)
			setEnv(t, tt.env)
			repo := releasedRepo(t)
			podman := fakePodman(t, tt.onRun)
			stderr := captureStderr(t)
			got, err := Generate(t.Context(), repo.root, alphaPackage("1.10.0"), false)
			printed := stderr()
			want := tt.want
			if want == "" {
				want = fallbackText(repo)
			}
			if err != nil || got != want {
				t.Errorf("Generate() = %q, %v, want %q; stderr %q", got, err, want, printed)
			}
			if calls := len(runs(t, podman)); calls != tt.runs {
				t.Errorf("runs = %d, want %d", calls, tt.runs)
			}
			if !strings.Contains(printed, tt.warning) {
				t.Errorf("stderr = %q, want %q", printed, tt.warning)
			}
		})
	}
}

// untilRemoved keeps the container alive until podman rm.
const untilRemoved = `touch "$dir/started"
while [[ ! -e $dir/rm ]]; do sleep 0.05; done
exit 137`

// checkRemoved checks that the only container was removed by its name.
func checkRemoved(t *testing.T, podman string) {
	t.Helper()
	calls := runs(t, podman)
	if len(calls) != 1 {
		t.Fatalf("runs = %d, want 1", len(calls))
	}
	removed := strings.Fields(readFile(t, filepath.Join(podman, "rm")))
	if len(removed) == 0 {
		t.Fatal("no podman rm")
	}
	for _, name := range removed {
		if name != calls[0][2] {
			t.Errorf("removed %q, want %q", name, calls[0][2])
		}
	}
}

func TestGenerate_deadline(t *testing.T) {
	modelEnv(t)
	t.Setenv("NOTES_TIMEOUT", "1")
	timeUnit = 2 * time.Second
	repo := releasedRepo(t)
	podman := fakePodman(t, untilRemoved)
	got, err := Generate(t.Context(), repo.root, alphaPackage("1.10.0"), false)
	if err != nil || got != fallbackText(repo) {
		t.Errorf("Generate() = %q, %v", got, err)
	}
	checkRemoved(t, podman)
}

func TestGenerate_cancel(t *testing.T) {
	modelEnv(t)
	repo := releasedRepo(t)
	podman := fakePodman(t, untilRemoved)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go func() {
		for ctx.Err() == nil {
			if _, err := os.Stat(filepath.Join(podman, "started")); err == nil {
				cancel()
			}
			time.Sleep(10 * time.Millisecond)
		}
	}()
	got, err := Generate(ctx, repo.root, alphaPackage("1.10.0"), false)
	if !errors.Is(err, context.Canceled) || got != "" {
		t.Errorf("Generate() = %q, %v, want context.Canceled", got, err)
	}
	checkRemoved(t, podman)
}

func TestGenerate_withoutModel(t *testing.T) {
	const keys = "LLM_URL, LLM_NAME and LLM_KEY are not all set"
	tests := []struct {
		name, unset, reason string
		dry                 bool
	}{
		{name: "no URL", unset: "LLM_URL", reason: keys},
		{name: "no name", unset: "LLM_NAME", reason: keys},
		{name: "no key", unset: "LLM_KEY", reason: keys},
		{name: "dry run", dry: true, reason: "BULGE_DRY_RUN is set"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			modelEnv(t)
			if tt.unset != "" {
				unsetEnv(t, tt.unset)
			}
			repo := releasedRepo(t)
			podman := fakePodman(t, answer("model"))
			stderr := captureStderr(t)
			got, err := Generate(t.Context(), repo.root, alphaPackage("1.10.0"), tt.dry)
			printed := stderr()
			if err != nil || got != fallbackText(repo) {
				t.Errorf("Generate() = %q, %v", got, err)
			}
			for _, part := range []string{tt.reason, "replaces the text of the release",
				"rerun the workflow"} {
				if !strings.Contains(printed, part) {
					t.Errorf("stderr = %q, want %q", printed, part)
				}
			}
			if calls := len(runs(t, podman)); calls != 0 {
				t.Errorf("runs = %d, want 0", calls)
			}
		})
	}
}

func Test_withoutCommands(t *testing.T) {
	// The second line has no newline at its end.
	const onRun = `printf '::set-output name=a::1\n'; printf '::set-output err' >&2
printf good >"$out/notes.md"`
	tests := []struct {
		name, actions string
	}{
		{name: "GitHub Actions", actions: "true"},
		{name: "elsewhere"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			modelEnv(t)
			t.Setenv("GITHUB_ACTIONS", tt.actions)
			repo := releasedRepo(t)
			fakePodman(t, onRun)
			stdout, stderr := capture(t, &os.Stdout), captureStderr(t)
			got, err := Generate(t.Context(), repo.root, alphaPackage("1.10.0"), false)
			out, printed := stdout(), stderr()
			if err != nil || got != "good" || out != "" {
				t.Fatalf("Generate() = %q, %v, stdout %q", got, err, out)
			}
			const live = "::set-output name=a::1\n::set-output err"
			if tt.actions == "" {
				if printed != live {
					t.Errorf("stderr = %q, want %q", printed, live)
				}
				return
			}
			rest, ok := strings.CutPrefix(printed, "::stop-commands::")
			token, rest, _ := strings.Cut(rest, "\n")
			if !ok || token == "" || rest != live+"\n::"+token+"::\n" {
				t.Errorf("stderr = %q", printed)
			}
		})
	}
}

func Test_redact(t *testing.T) {
	tests := []struct {
		name string
		env  map[string]string
		text string
		want string
	}{
		{name: "no secrets", text: "plain text", want: "plain text"},
		{name: "every variable", env: map[string]string{"GH_TOKEN": "t1", "LLM_URL": "u2",
			"LLM_NAME": "n3", "LLM_KEY": "k4", "SEARCH_MCP_URL": "s5",
			"SEARCH_MCP_KEY": "s6", "FETCH_MCP_URL": "f7", "FETCH_MCP_KEY": "f8"},
			text: "t1 u2 n3 k4 s5 s6 f7 f8",
			want: strings.TrimSpace(strings.Repeat("REDACTED ", 8))},
		{name: "secret inside a secret", env: map[string]string{"GH_TOKEN": "abc",
			"LLM_KEY": "xx-abc-yy"}, text: "xx-abc-yy abc", want: "REDACTED REDACTED"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			clearEnv(t)
			setEnv(t, tt.env)
			if got := redact(tt.text); got != tt.want {
				t.Errorf("redact() = %q, want %q", got, tt.want)
			}
		})
	}
}

func Test_fallback(t *testing.T) {
	const head = "## Package\nalpha 1.10.0\n## Changes\n"
	tests := []struct {
		name string
		env  map[string]string
		h    history
		want string
	}{
		{name: "first release", h: history{head: "h"},
			want: "## Package\nalpha 1.10.0\n## First release\n" +
				"This is the first release of the package.\n" + fallbackEnd},
		{name: "commits", h: history{tag: "alpha-v1.9.0", base: "b",
			log: "a1 one\nb2 two"},
			want: head + "- a1 one\n- b2 two\n" + fallbackEnd},
		{name: "no commits", h: history{tag: "alpha-v1.9.0", base: "b"},
			want: head + "- No commits of the package since alpha-v1.9.0.\n" + fallbackEnd},
		{name: "secret is the name of the package",
			env: map[string]string{"LLM_NAME": "alpha"},
			h:   history{tag: "alpha-v1.9.0", base: "b"},
			want: "## Package\nREDACTED 1.10.0\n## Changes\n" +
				"- No commits of the package since REDACTED-v1.9.0.\n" + fallbackEnd},
		{name: "one title over the limit", h: history{tag: "alpha-v1.9.0", base: "b",
			log: "a1 " + strings.Repeat("x", limit)},
			want: head + "- …and 1 more\n" + fallbackEnd},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			clearEnv(t)
			setEnv(t, tt.env)
			p := alphaPackage("1.10.0")
			got := fallback(p, tt.h)
			if got != tt.want {
				t.Errorf("fallback() = %q, want %q", got, tt.want)
			}
			if again := fallback(p, tt.h); again != got {
				t.Errorf("fallback() again = %q, want %q", again, got)
			}
		})
	}
}

// checkCut checks a list that does not fit: it keeps the limit and counts every commit.
func checkCut(t *testing.T, text string, commits int) {
	t.Helper()
	if size := utf8.RuneCountInString(text); size > limit {
		t.Errorf("fallback() has %d characters", size)
	}
	list, ok := strings.CutSuffix(text, "\n"+fallbackEnd)
	_, list, found := strings.Cut(list, "## Changes\n")
	if !ok || !found {
		t.Fatalf("fallback() = %q", text)
	}
	lines := strings.Split(list, "\n")
	var left int
	if _, err := fmt.Sscanf(lines[len(lines)-1], "- …and %d more", &left); err != nil {
		t.Fatalf("last line %q: %v", lines[len(lines)-1], err)
	}
	if shown := len(lines) - 1; shown == 0 || left+shown != commits {
		t.Errorf("shown %d and %d more of %d commits", shown, left, commits)
	}
}

func Test_fallback_limit(t *testing.T) {
	tests := []struct {
		name, commit string
		env          map[string]string
		count        int
	}{
		{name: "long list", commit: "a1 title of a commit ю", count: 1000},
		// REDACTED is longer than the secret, so the list grows after the replacement.
		{name: "replacement longer than the secret", commit: "a1 zzzzzzzzzz", count: 200,
			env: map[string]string{"LLM_KEY": "z"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			clearEnv(t)
			setEnv(t, tt.env)
			log := strings.TrimSuffix(strings.Repeat(tt.commit+"\n", tt.count), "\n")
			p, h := alphaPackage("1.10.0"), history{tag: "alpha-v1.9.0", base: "b", log: log}
			got := fallback(p, h)
			checkCut(t, got, tt.count)
			if again := fallback(p, h); again != got {
				t.Error("fallback() does not repeat")
			}
			if tt.env != nil && strings.Contains(got, "zz") {
				t.Errorf("fallback() has the secret: %q", got)
			}
		})
	}
}
