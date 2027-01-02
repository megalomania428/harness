// Package notes describes a release with an LLM, or with the list of its commits.
package notes // cspell:ignore userns

import (
	"context"
	"crypto/rand"
	_ "embed"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	ci "github.com/megalomania428/go-lib-ci"
	"github.com/megalomania428/harness/golang/internal/manifest"
	"github.com/megalomania428/harness/golang/internal/run"
)

const (
	// limit is the length of the notes in Unicode characters.
	limit = 4096
	// maxFileSize keeps a runaway answer out of the memory.
	maxFileSize  = 1 << 20
	defaultImage = "ghcr.io/megalomania428/review-pi_dev:latest"
	repoMount    = "/workspace/repo"
)

//go:embed prompt.md
var prompt string

// delays are the pauses before the calls of the model. Tests shorten them.
var delays = []time.Duration{0, 3 * time.Second, 9 * time.Second, 15 * time.Second}

// secretNames are the variables that the workflow fills from its secrets.
var secretNames = []string{"GH_TOKEN", "LLM_URL", "LLM_NAME", "LLM_KEY",
	"SEARCH_MCP_URL", "SEARCH_MCP_KEY", "FETCH_MCP_URL", "FETCH_MCP_KEY"}

// Generate returns the notes of the version of p at HEAD. A failure of the model gives
// the list of commits, while a failure of git or a cancelled ctx is an error.
func Generate(ctx context.Context, root string, p manifest.Package, dry bool,
) (string, error) {
	h, err := readHistory(ctx, root, p)
	if err != nil {
		return "", fmt.Errorf("history of %s: %w", p.Name, err)
	}
	var text string
	switch {
	case dry:
		err = errors.New("BULGE_DRY_RUN is set")
	case os.Getenv("LLM_URL") == "" || os.Getenv("LLM_NAME") == "" ||
		os.Getenv("LLM_KEY") == "":
		err = errors.New("LLM_URL, LLM_NAME and LLM_KEY are not all set")
	default:
		text, err = ask(ctx, root, p, h)
	}
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "warning: no LLM release notes: %v\nwarning: the list of "+
			"commits replaces the text of the release if it exists; rerun the workflow to "+
			"generate the notes again\n", err)
		return fallback(p, h), nil
	}
	return text, nil
}

// fallback lists the commits since the previous release, as many as the limit allows.
func fallback(p manifest.Package, h history) string {
	const end = "\nGenerated without LLM release notes."
	text := "## Package\n" + redact(p.Name+" "+p.Version) + "\n"
	if h.base == "" {
		return text + "## First release\nThis is the first release of the package.\n" + end
	}
	text += "## Changes\n"
	// A replacement may be longer than the secret, so it comes before the limit.
	log := strings.TrimSpace(redact(h.log))
	if log == "" {
		return text + "- No commits of the package since " + redact(h.tag) + ".\n" + end
	}
	commits := strings.Split(log, "\n")
	room := limit - utf8.RuneCountInString(text+end)
	for i, commit := range commits {
		line := "- " + commit + "\n"
		size := utf8.RuneCountInString(line)
		reserve := 0
		if left := len(commits) - i - 1; left > 0 {
			reserve = utf8.RuneCountInString(more(left))
		}
		if size+reserve > room {
			return text + more(len(commits)-i) + end
		}
		text += line
		room -= size
	}
	return text + end
}

func more(count int) string { return fmt.Sprintf("- …and %d more\n", count) }

// ask prepares the context and calls the model until it writes suitable notes.
func ask(ctx context.Context, root string, p manifest.Package, h history,
) (string, error) {
	// The deadline leaves the job time for the fallback and the release.
	ctx, cancel := context.WithTimeout(ctx, timeout())
	defer cancel()
	temp, err := os.MkdirTemp("", "bulge-notes-")
	if err != nil {
		return "", err
	}
	defer func() { _ = os.RemoveAll(temp) }()
	// podman takes a relative path for the name of a volume.
	if temp, err = filepath.Abs(temp); err != nil {
		return "", err
	}
	for _, name := range []string{"notes", "config", "out"} {
		if err := os.Mkdir(filepath.Join(temp, name), 0o700); err != nil {
			return "", err
		}
	}
	if err := writeContext(filepath.Join(temp, "notes"), root, p, h); err != nil {
		return "", err
	}
	extended, err := extensions(root)
	if err != nil {
		return "", err
	}
	if err := writeConfig(filepath.Join(temp, "config"), extended != ""); err != nil {
		return "", err
	}
	args := podmanArgs(root, temp, extended, p, h)
	for _, delay := range delays {
		select {
		case <-ctx.Done():
		case <-time.After(delay):
		}
		if ctx.Err() != nil {
			return "", errors.Join(ctx.Err(), err)
		}
		var text string
		text, err = call(ctx, args, filepath.Join(temp, "out", "notes.md"))
		// An answer that came after the deadline does not count.
		if ctx.Err() == nil && err == nil {
			return text, nil
		}
	}
	return "", errors.Join(ctx.Err(), err)
}

// call runs the model once and returns the notes it wrote to file.
func call(ctx context.Context, args []string, file string) (string, error) {
	// A file left by the previous call must not pass for the notes of this one.
	if err := os.RemoveAll(file); err != nil {
		return "", err
	}
	failure := withoutCommands(func() error { return run.Podman(ctx, args) })
	text, err := readNotes(file)
	if err != nil {
		return "", errors.Join(failure, err)
	}
	if failure != nil {
		// pi may fail after writing the notes, for example on a later request.
		fmt.Fprintf(os.Stderr, "warning: the container of the release notes: %v\n", failure)
	}
	return text, nil
}

// readNotes accepts only a regular file: the model controls the directory and could
// leave a link to a file of the host there.
func readNotes(file string) (string, error) {
	info, err := os.Lstat(file)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Size() > maxFileSize {
		return "", fmt.Errorf("%s is not a regular file up to %d bytes", file, maxFileSize)
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return "", err
	}
	text := strings.TrimSpace(redact(string(data)))
	if size := utf8.RuneCountInString(text); size == 0 || size > limit {
		return "", fmt.Errorf("the notes have %d characters, expected 1 to %d", size, limit)
	}
	return text, nil
}

// writeContext writes the files that the model reads in /workspace/notes.
func writeContext(dir, root string, p manifest.Package, h history) error {
	about := fmt.Sprintf("Package: %s\nVersion: %s\nDirectory: %s\n", p.Name, p.Version,
		p.Dir)
	files := map[string]string{"prompt.md": prompt}
	if h.base == "" {
		about += "This is the first release of this package.\n"
	} else {
		about += "Previous release: " + h.tag + "\n"
		files["changes.log"], files["changes.diff"] = h.log, h.diff
	}
	for _, name := range []string{"package.json", "build.yaml", "README.md"} {
		data, err := os.ReadFile(filepath.Join(root, p.Dir, name))
		if errors.Is(err, fs.ErrNotExist) {
			continue // Only README.md is optional, the manifest has read the others.
		}
		if err != nil {
			return err
		}
		about += "\n# File " + name + "\n\n" + string(data)
	}
	files["package.md"] = about
	for name, data := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(data), 0o600); err != nil {
			return err
		}
	}
	return nil
}

// podmanArgs are the options, the image and the pi command of a call.
func podmanArgs(root, temp, extended string, p manifest.Package, h history) []string {
	// keep-id maps the runner user to the image user, so the mounts are writable.
	args := []string{"--userns=keep-id:uid=1000,gid=1000", "--workdir", "/workspace/notes",
		"--env", "PI_MCP_CONFIG_MODE=exclusive", "--env", "GIT_CONFIG_COUNT=1",
		"--env", "GIT_CONFIG_KEY_0=safe.directory",
		"--env", "GIT_CONFIG_VALUE_0=" + repoMount,
		"--volume", root + ":" + repoMount,
		"--volume", filepath.Join(temp, "notes") + ":/workspace/notes",
		"--volume", filepath.Join(temp, "out") + ":/workspace/out"}
	for _, name := range []string{"settings.json", "models.json", "mcp.json"} {
		args = append(args, "--volume",
			filepath.Join(temp, "config", name)+":/home/coder/.pi/agent/"+name+":ro")
	}
	command := []string{ci.EnvDefault("NOTES_IMAGE", defaultImage), "pi",
		"--mcp-config", "/home/coder/.pi/agent/mcp.json", "--no-session",
		"--no-context-files", "--append-system-prompt", "/workspace/notes/prompt.md"}
	if extended != "" {
		for _, name := range extensionNames {
			mount := path.Join("/opt/notes", name)
			args = append(args, "--volume", filepath.Join(extended, name)+":"+mount+":ro")
			command = append(command, "-e", mount)
		}
	}
	command = append(command, "-p", message(p, h), "@package.md")
	// changes.diff can overflow the context of the model, which reads it from the mount.
	if h.base != "" {
		command = append(command, "@changes.log")
	}
	return append(args, command...)
}

func message(p manifest.Package, h history) string {
	text := fmt.Sprintf("Write the release notes for %s %s from the directory %s of the "+
		"Git repository %s. ", p.Name, p.Version, p.Dir, repoMount)
	if h.base == "" {
		text += fmt.Sprintf("This is the first release: the current commit is %s and there "+
			"is no previous release to compare. ", h.head)
	} else {
		text += fmt.Sprintf("Study the changes between the previous release commit %s and "+
			"the current commit %s. ", h.base, h.head)
	}
	return text + fmt.Sprintf("The release context is in /workspace/notes. Write the "+
		"release notes with the write tool to /workspace/out/notes.md; the file must not "+
		"exceed %d characters. Before finishing, check its length with wc -m and shorten it "+
		"when it is longer.", limit)
}

// withoutCommands stops the workflow commands of GitHub while show prints the live log:
// the untrusted context can make the model print one.
func withoutCommands(show func() error) error {
	if os.Getenv("GITHUB_ACTIONS") != "true" {
		return show()
	}
	token := rand.Text()
	fmt.Fprintf(os.Stderr, "::stop-commands::%s\n", token)
	// The log may end without a newline, and a command must start a line.
	defer fmt.Fprintf(os.Stderr, "\n::%s::\n", token)
	return show()
}

// redact replaces the longest values first: a secret may contain another one.
func redact(text string) string {
	var values []string
	for _, name := range secretNames {
		if value := os.Getenv(name); value != "" {
			values = append(values, value)
		}
	}
	slices.SortFunc(values, func(a, b string) int { return len(b) - len(a) })
	for _, value := range values {
		text = strings.ReplaceAll(text, value, "REDACTED")
	}
	return text
}
