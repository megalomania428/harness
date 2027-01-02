// Package notes finds the previous release of a package and the changes since it.
package notes // cspell:ignore NOSYSTEM gpgsig

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/megalomania428/harness/golang/internal/manifest"
)

// testRepo is a temporary repository with the packages alpha and beta.
type testRepo struct {
	t    *testing.T
	root string
}

// isolateGit keeps inherited repository variables from redirecting the fixtures.
func isolateGit(t *testing.T) {
	t.Helper()
	out, err := exec.Command("git", "rev-parse", "--local-env-vars").Output()
	if err != nil {
		t.Fatalf("git rev-parse --local-env-vars: %v", err)
	}
	for _, key := range strings.Fields(string(out)) {
		unsetEnv(t, key)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", "/dev/null")
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	for _, role := range []string{"AUTHOR", "COMMITTER"} {
		t.Setenv("GIT_"+role+"_NAME", "Test")
		t.Setenv("GIT_"+role+"_EMAIL", "test@example.com")
	}
}

func unsetEnv(t *testing.T, key string) {
	t.Helper()
	t.Setenv(key, "") // Registers the restore of the inherited value.
	if err := os.Unsetenv(key); err != nil {
		t.Fatal(err)
	}
}

func emptyRepo(t *testing.T) *testRepo {
	t.Helper()
	isolateGit(t)
	repo := &testRepo{t: t, root: t.TempDir()}
	repo.git("init", "-q", "-b", "master")
	return repo
}

func newTestRepo(t *testing.T) *testRepo {
	t.Helper()
	repo := emptyRepo(t)
	repo.write("alpha/package.json", `{"version":"1.10.0"}`)
	repo.write("alpha/build.yaml", "image: img\ntests:\n  pre:\n    steps: [a]\n")
	repo.write("beta/package.json", `{"version":"1.9.0"}`)
	repo.commit("initial")
	return repo
}

func (r *testRepo) git(args ...string) string {
	r.t.Helper()
	command := exec.Command("git", append([]string{"-C", r.root}, args...)...)
	out, err := command.CombinedOutput()
	if err != nil {
		r.t.Fatalf("git %q: %v: %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func (r *testRepo) write(file, content string) {
	r.t.Helper()
	full := filepath.Join(r.root, file)
	if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
		r.t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
		r.t.Fatal(err)
	}
}

func (r *testRepo) commit(subject string) {
	r.t.Helper()
	r.git("add", "-A")
	r.git("commit", "-q", "--allow-empty", "-m", subject)
}

// change writes a line to the file and commits it.
func (r *testRepo) change(file, line, subject string) {
	r.t.Helper()
	r.write(file, line+"\n")
	r.commit(subject)
}

// signedChange commits the line to the file with a signature that needs no key, and makes
// git log show it through a fake gpg.
func (r *testRepo) signedChange(file, line, subject string) {
	r.t.Helper()
	gpg := filepath.Join(r.t.TempDir(), "gpg")
	fake := "#!/usr/bin/env bash\necho 'fake gpg output' >&2\nexit 1\n"
	if err := os.WriteFile(gpg, []byte(fake), 0o700); err != nil {
		r.t.Fatal(err)
	}
	r.git("config", "gpg.program", gpg)
	r.git("config", "log.showSignature", "true")
	r.write(file, line+"\n")
	r.git("add", "-A")
	const ident = "Test <test@example.com> 1700000000 +0000"
	r.write(".git/signed", fmt.Sprintf("tree %s\nparent %s\nauthor %s\ncommitter %s\n"+
		"gpgsig -----BEGIN PGP SIGNATURE-----\n \n AAAA\n -----END PGP SIGNATURE-----\n\n%s\n",
		r.git("write-tree"), r.git("rev-parse", "HEAD"), ident, ident, subject))
	commit := r.git("hash-object", "-t", "commit", "-w", ".git/signed")
	r.git("reset", "-q", "--soft", commit)
}

// side makes the changes on a branch and merges it into master with these options.
func (r *testRepo) side(changes func(), options ...string) {
	r.t.Helper()
	r.git("checkout", "-q", "-b", "side")
	changes()
	r.git("checkout", "-q", "master")
	r.change("beta/master.txt", "beta-master", "beta on master")
	args := append([]string{"merge", "-q", "--no-ff", "-m", "merge side"}, options...)
	r.git(append(args, "side")...)
}

func alphaPackage(version string, shared ...string) manifest.Package {
	return manifest.Package{Name: "alpha", Dir: "alpha", Version: version, Shared: shared}
}

// captureStderr returns what is written to os.Stderr until the returned function runs.
func captureStderr(t *testing.T) func() string {
	t.Helper()
	return capture(t, &os.Stderr)
}

func capture(t *testing.T, stream **os.File) func() string {
	t.Helper()
	file, err := os.Create(filepath.Join(t.TempDir(), "stream"))
	if err != nil {
		t.Fatal(err)
	}
	original := *stream
	t.Cleanup(func() { *stream = original })
	*stream = file
	return func() string {
		t.Helper()
		*stream = original
		data, err := os.ReadFile(file.Name())
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
}

func subjects(log string) (list []string) {
	for line := range strings.Lines(log) {
		_, subject, _ := strings.Cut(strings.TrimSuffix(line, "\n"), " ")
		list = append(list, subject)
	}
	slices.Sort(list)
	return list
}

func Test_readHistory(t *testing.T) {
	globs := []string{"lib", "a/**/x.txt", "b/*.txt", "c/[!x]*", "d/?.md"}
	globFiles := []string{"lib/deep/file", "a/x.txt", "a/b/c/x.txt", "b/y.txt",
		"b/c/y.txt", "c/!a", "c/x", "c/a", "d/я.md"}
	tests := []struct {
		name   string
		shared []string
		before func(r *testRepo)
		after  func(r *testRepo)
		log    []string
		diff   []string
		absent []string
	}{
		{name: "package and shared without beta", shared: []string{"common.txt"},
			after: func(r *testRepo) {
				r.change("alpha/index.js", "alpha-line", "alpha change")
				r.change("common.txt", "common-line", "common change")
				r.change("beta/index.js", "beta-line", "beta change")
			},
			log:    []string{"alpha change", "common change"},
			diff:   []string{"alpha-line", "common-line"},
			absent: []string{"beta-line"}},
		{name: "shared patterns", shared: globs,
			after: func(r *testRepo) {
				for _, file := range globFiles {
					r.change(file, "line of "+file, "change "+file)
				}
			},
			log: []string{"change a/b/c/x.txt", "change a/x.txt", "change b/y.txt",
				"change c/!a", "change c/x", "change d/я.md", "change lib/deep/file"},
			diff: []string{"line of lib/deep/file", "line of a/x.txt", "line of a/b/c/x.txt",
				"line of b/y.txt", "line of c/!a", "line of c/x", "line of d/я.md"},
			absent: []string{"line of b/c/y.txt", "line of c/a"}},
		{name: "shared file changed back", shared: []string{"common.txt"},
			before: func(r *testRepo) { r.change("common.txt", "original-line", "common") },
			after: func(r *testRepo) {
				r.change("common.txt", "temporary-line", "change common")
				r.change("common.txt", "original-line", "restore common")
			},
			log:    []string{"change common", "restore common"},
			absent: []string{"temporary-line", "original-line"}},
		{name: "shared file of a merged branch", shared: []string{"common.txt"},
			after: func(r *testRepo) {
				r.side(func() { r.change("common.txt", "side-line", "side change") })
			},
			log: []string{"side change"}, diff: []string{"side-line"},
			absent: []string{"beta-master"}},
		{name: "shared file of a discarded branch", shared: []string{"common.txt"},
			after: func(r *testRepo) {
				r.side(func() { r.change("common.txt", "side-line", "side change") },
					"-s", "ours")
			},
			log: []string{"side change"}, absent: []string{"side-line"}},
		{name: "package file of a discarded branch",
			after: func(r *testRepo) {
				r.side(func() { r.change("alpha/side.js", "side-line", "side change") },
					"-s", "ours")
			},
			log: []string{"side change"}, absent: []string{"side-line"}},
		// The diffs of the merge skip a file that both histories hold with the same content.
		{name: "root commit of a discarded history", shared: []string{"common.txt"},
			before: func(r *testRepo) { r.change("common.txt", "same-line", "common") },
			after: func(r *testRepo) {
				r.git("config", "log.showRoot", "false")
				r.git("checkout", "-q", "--orphan", "other")
				r.git("rm", "-rfq", ".")
				r.change("common.txt", "same-line", "root change")
				r.git("checkout", "-q", "master")
				r.git("merge", "-q", "--allow-unrelated-histories", "-s", "ours",
					"-m", "merge other", "other")
			},
			log: []string{"root change"}, absent: []string{"same-line"}},
		{name: "literal path of a file with brackets", shared: []string{"e/*"},
			before: func(r *testRepo) { r.change("e/x.md", "unchanged-line", "e x") },
			after: func(r *testRepo) {
				r.change("e/[x].md", "bracket-line", "bracket change")
			},
			log: []string{"bracket change"}, diff: []string{"bracket-line"},
			absent: []string{"unchanged-line"}},
		{name: "no shared file changed", shared: []string{"common.txt"},
			after: func(r *testRepo) {
				r.change("alpha/index.js", "alpha-line", "alpha change")
				r.change("other.txt", "other-line", "other change")
			},
			log: []string{"alpha change"}, diff: []string{"alpha-line"},
			absent: []string{"other-line"}},
		{name: "star selects a file of the root", shared: []string{"*"},
			after: func(r *testRepo) {
				r.change("root.txt", "root-line", "root change")
				r.change("beta/index.js", "beta-line", "beta change")
			},
			log: []string{"root change"}, diff: []string{"root-line"},
			absent: []string{"beta-line"}},
		{name: "deleted shared file", shared: []string{"common.txt"},
			before: func(r *testRepo) { r.change("common.txt", "deleted-line", "common") },
			after: func(r *testRepo) {
				r.git("rm", "-q", "common.txt")
				r.commit("delete common")
			},
			log: []string{"delete common"}, diff: []string{"-deleted-line"}},
		{name: "signed commit with log.showSignature", shared: []string{"common.txt"},
			after: func(r *testRepo) {
				r.signedChange("common.txt", "signed-line", "signed change")
			},
			log: []string{"signed change"}, diff: []string{"signed-line"}},
		{name: "shared file replaced by a directory", shared: []string{"bin/*"},
			before: func(r *testRepo) { r.change("bin/tool", "tool-line", "add tool") },
			after: func(r *testRepo) {
				r.git("rm", "-q", "bin/tool")
				r.change("bin/tool/linux", "linux-line", "replace tool")
				r.change("bin/tool/linux", "newer-line", "change linux")
			},
			log: []string{"replace tool"}, diff: []string{"-tool-line"},
			absent: []string{"linux-line", "newer-line"}},
		// The exclusion of the file x/k would also drop the shared file x/k/y below it.
		{name: "shared file below a former file", shared: []string{"*", "x/*/y"},
			before: func(r *testRepo) { r.change("x", "x-line", "add x") },
			after: func(r *testRepo) {
				r.git("rm", "-q", "x")
				r.change("x/k", "k-line", "replace x")
				r.git("rm", "-q", "x/k")
				r.change("x/k/y", "y-line", "add y")
			},
			log: []string{"add y", "replace x"}, diff: []string{"-x-line", "y-line"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			repo := newTestRepo(t)
			if tt.before != nil {
				tt.before(repo)
			}
			repo.git("tag", "-a", "-m", "release", "alpha-v1.9.0")
			tt.after(repo)
			got, err := readHistory(t.Context(), repo.root,
				alphaPackage("1.10.0", tt.shared...))
			if err != nil {
				t.Fatalf("readHistory() error = %v", err)
			}
			base := repo.git("rev-parse", "alpha-v1.9.0^{commit}")
			head := repo.git("rev-parse", "HEAD")
			if got.tag != "alpha-v1.9.0" || got.base != base || got.head != head {
				t.Errorf("tag, base, head = %q, %q, %q, want alpha-v1.9.0, %q, %q",
					got.tag, got.base, got.head, base, head)
			}
			slices.Sort(tt.log)
			if list := subjects(got.log); !slices.Equal(list, tt.log) {
				t.Errorf("log = %q, want %q", list, tt.log)
			}
			lines := strings.Split(got.diff, "\n")
			for _, want := range tt.diff {
				if !strings.HasPrefix(want, "-") {
					want = "+" + want
				}
				if !slices.Contains(lines, want) {
					t.Errorf("diff lacks %q:\n%s", want, got.diff)
				}
			}
			for _, unwanted := range tt.absent {
				if slices.Contains(lines, "+"+unwanted) ||
					slices.Contains(lines, "-"+unwanted) {
					t.Errorf("diff has %q:\n%s", unwanted, got.diff)
				}
			}
		})
	}
}

func Test_readHistory_firstAndBroken(t *testing.T) {
	tests := []struct {
		name    string
		repo    func(t *testing.T) *testRepo
		wantErr bool
	}{
		{name: "first release", repo: newTestRepo},
		{name: "shallow clone", wantErr: true, repo: func(t *testing.T) *testRepo {
			repo := newTestRepo(t)
			repo.write(".git/shallow", repo.git("rev-parse", "HEAD")+"\n")
			return repo
		}},
		{name: "no commits", wantErr: true, repo: emptyRepo},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			repo := tt.repo(t)
			got, err := readHistory(t.Context(), repo.root, alphaPackage("1.10.0"))
			if (err != nil) != tt.wantErr {
				t.Fatalf("readHistory() error = %v, wantErr %v", err, tt.wantErr)
			}
			if !tt.wantErr {
				want := history{head: repo.git("rev-parse", "HEAD")}
				if got != want {
					t.Errorf("readHistory() = %+v, want %+v", got, want)
				}
			}
		})
	}
}

func Test_previousTag(t *testing.T) {
	tagged := func(names ...string) func(r *testRepo) {
		return func(r *testRepo) {
			for _, name := range names {
				r.change("alpha/index.js", name, "release "+name)
				r.git("tag", name)
			}
		}
	}
	releases := func(r *testRepo) {
		tagged("alpha-v1.0.0", "alpha-v1.1.0", "beta-v1.9.0")(r)
		r.change("alpha/index.js", "rc", "candidate")
		r.git("tag", "-a", "-m", "candidate", "alpha-v1.10.0-rc.1")
	}
	branch := func(r *testRepo) {
		r.git("checkout", "-q", "-b", "side")
		tagged("alpha-v1.2.0", "alpha-v1.3.0")(r)
		r.git("checkout", "-q", "master")
	}
	tests := []struct {
		name    string
		version string
		setup   func(r *testRepo)
		want    string
		warning string
	}{
		{name: "release after a candidate", version: "1.10.0", setup: releases,
			want: "alpha-v1.10.0-rc.1"},
		{name: "candidate", version: "1.10.0-rc.1", setup: releases, want: "alpha-v1.1.0"},
		// In the order of the ref names 1.9.0 comes after 1.10.0.
		{name: "versions out of the order of names", version: "1.11.0",
			setup: tagged("alpha-v1.9.0", "alpha-v1.10.0"), want: "alpha-v1.10.0"},
		{name: "equal and higher versions", version: "1.10.0",
			setup: tagged("alpha-v1.0.0", "alpha-v1.10.0", "alpha-v2.0.0"),
			want:  "alpha-v1.0.0"},
		{name: "not canonical and another package", version: "1.10.0",
			setup: tagged("alpha-v1.0.0", "alpha-v1.2", "alpha-v1.2.0+meta",
				"alpha-viewer-v1.0.0"),
			want: "alpha-v1.0.0"},
		{name: "lower tags only in a branch", version: "1.10.0", setup: branch,
			warning: "warning: alpha-v1.3.0 is not in the history of HEAD"},
		{name: "no lower tags", version: "1.10.0", setup: tagged("alpha-v2.0.0")},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			repo := newTestRepo(t)
			tt.setup(repo)
			stderr := captureStderr(t)
			got, err := previousTag(t.Context(), repo.root, alphaPackage(tt.version))
			printed := stderr()
			if err != nil || got != tt.want {
				t.Errorf("previousTag() = %q, %v, want %q", got, err, tt.want)
			}
			if tt.warning == "" && printed != "" || !strings.Contains(printed, tt.warning) {
				t.Errorf("stderr = %q, want %q", printed, tt.warning)
			}
		})
	}
}
