package selector

// cspell:ignore NOSYSTEM pkgs

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/megalomania428/harness/golang/internal/manifest"
)

func git(t *testing.T, dir string, args ...string) {
	t.Helper()
	command := exec.Command("git", append([]string{"-C", dir}, args...)...)
	out, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v: %s", args, err, out)
	}
}

func write(t *testing.T, dir, file, content string) {
	t.Helper()
	full := filepath.Join(dir, file)
	if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// isolateGit keeps inherited repository variables from redirecting the fixtures.
func isolateGit(t *testing.T) {
	t.Helper()
	out, err := exec.Command("git", "rev-parse", "--local-env-vars").Output()
	if err != nil {
		t.Fatalf("git rev-parse --local-env-vars: %v", err)
	}
	for _, key := range strings.Fields(string(out)) {
		t.Setenv(key, "") // Registers the restore of the inherited value.
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("GIT_CONFIG_GLOBAL", "/dev/null")
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
}

// divergedRepo leaves HEAD on a pull request branch behind a moved origin/master.
func divergedRepo(t *testing.T) string {
	t.Helper()
	isolateGit(t)
	for _, role := range []string{"AUTHOR", "COMMITTER"} {
		t.Setenv("GIT_"+role+"_NAME", "Test")
		t.Setenv("GIT_"+role+"_EMAIL", "test@example.com")
	}
	dir := t.TempDir()
	git(t, dir, "init", "-q", "-b", "master")
	for _, name := range []string{"alpha", "beta"} {
		write(t, dir, name+"/package.json", `{"version":"1.2.3"}`)
		write(t, dir, name+"/file", name+"\n")
	}
	write(t, dir, "alpha/build.yaml", "image: img\n")
	write(t, dir, "beta/build.yaml", "image: img\nshared: [common/**]\n")
	write(t, dir, "common/file", "common\n")
	write(t, dir, "golang/file", "golang\n")
	git(t, dir, "add", "-A")
	git(t, dir, "commit", "-qm", "base")
	git(t, dir, "branch", "pr")
	write(t, dir, "beta/upstream", "upstream\n")
	git(t, dir, "add", "-A")
	git(t, dir, "commit", "-qm", "upstream")
	git(t, dir, "update-ref", "refs/remotes/origin/master", "HEAD")
	git(t, dir, "checkout", "-q", "pr")
	return dir
}

func Test_selectPR(t *testing.T) {
	type args struct {
		ctx    context.Context
		change func(*testing.T, string)
	}
	touch := func(files ...string) args {
		return args{context.Background(), func(t *testing.T, dir string) {
			for _, file := range files {
				write(t, dir, file, "changed\n")
			}
		}}
	}
	move := func(from, to string) args {
		return args{context.Background(), func(t *testing.T, dir string) {
			git(t, dir, "mv", from, to)
		}}
	}
	removed := args{context.Background(), func(t *testing.T, dir string) {
		git(t, dir, "rm", "-q", "beta/build.yaml", "beta/package.json")
		write(t, dir, "alpha/file", "changed\n")
	}}
	const (
		same = `{"pull_request":{"head":{"repo":{"full_name":"owner/repo"}},` +
			`"user":{"login":"builder"}}}`
		fork = `{"pull_request":{"head":{"repo":{"full_name":"other/repo"}},` +
			`"user":{"login":"builder"}}}`
		bot = `{"pull_request":{"head":{"repo":{"full_name":"owner/repo"}},` +
			`"user":{"login":"dependabot[bot]"}}}`
		partial = `{"pull_request":{"head":{}}}`
	)
	both := []string{"alpha", "beta"}
	tests := []struct {
		name    string
		args    args
		payload string
		base    string
		want    []string
		wantErr bool
	}{
		{name: "no own changes", args: touch(), payload: same},
		{name: "package directory", args: touch("alpha/file"), payload: same,
			want: []string{"alpha"}},
		{name: "shared", args: touch("common/file"), payload: same,
			want: []string{"beta"}},
		{name: "golang", args: touch("golang/file"), payload: same, want: both},
		{name: "rename", args: move("alpha/file", "beta/moved"), payload: same,
			want: both},
		{name: "rename out of shared", args: move("common/file", "alpha/moved"),
			payload: same, want: both},
		{name: "removed recipe", args: removed, payload: same, want: []string{"alpha"}},
		{name: "missing base", args: touch("alpha/file"), payload: same, base: "gone",
			wantErr: true},
		{name: "fork", args: touch("alpha/file"), payload: fork, wantErr: true},
		{name: "dependabot", args: touch("alpha/file"), payload: bot, wantErr: true},
		{name: "incomplete", args: touch("alpha/file"), payload: partial, wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := divergedRepo(t)
			tt.args.change(t, dir)
			git(t, dir, "add", "-A")
			git(t, dir, "commit", "-qm", "change", "--allow-empty")
			event := filepath.Join(t.TempDir(), "event.json")
			write(t, filepath.Dir(event), "event.json", tt.payload)
			t.Setenv("GITHUB_EVENT_PATH", event)
			t.Setenv("GITHUB_REPOSITORY", "owner/repo")
			if tt.base == "" {
				tt.base = "master"
			}
			t.Setenv("GITHUB_BASE_REF", tt.base)
			pkgs, err := manifest.Load(tt.args.ctx, dir)
			if err != nil {
				t.Fatal(err)
			}
			got, err := selectPR(tt.args.ctx, dir, pkgs)
			if (err != nil) != tt.wantErr {
				t.Fatalf("selectPR() error = %v, wantErr %v", err, tt.wantErr)
			}
			var names []string
			for _, p := range got {
				names = append(names, p.Name)
			}
			if !slices.Equal(names, tt.want) {
				t.Errorf("selectPR() = %v, want %v", names, tt.want)
			}
		})
	}
}
