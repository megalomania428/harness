package run // cspell:ignore userns

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/megalomania428/harness/golang/internal/deps"
	"github.com/megalomania428/harness/golang/internal/manifest"
)

// cleanEnv drops the variables that the code reads from the runner.
func cleanEnv(t *testing.T) {
	t.Helper()
	for _, kv := range os.Environ() {
		key, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(key, "BULGE_") || strings.HasPrefix(key, "GITHUB_") ||
			key == "GH_TOKEN" {
			t.Setenv(key, "") // Registers the restore of the inherited value.
			if err := os.Unsetenv(key); err != nil {
				t.Fatal(err)
			}
		}
	}
	t.Setenv("TMPDIR", t.TempDir())
	t.Setenv("BULGE_CACHE_DIR", t.TempDir())
}

func write(t *testing.T, file, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// fixture has a package with one downloaded dependency and one packed tarball.
func fixture(t *testing.T, p manifest.Package) string {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, p.Dir), 0o700); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(deps.Dir(root, p), "d.tgz"), "")
	write(t, filepath.Join(p.OutDir(root), "alpha-1.tgz"), "")
	return root
}

func lines(t *testing.T, file string) []string {
	t.Helper()
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
}

func TestTarget(t *testing.T) {
	const listEnv = `env | grep '^BULGE_' | cut -d= -f1 | sort >names
[[ ! -v GH_TOKEN ]]
[[ ${OUTSIDE} == seen ]]`
	job := func(target string, steps ...string) []manifest.Job {
		return []manifest.Job{{Target: target, Host: true, Steps: steps}}
	}
	alpha := manifest.Package{Name: "alpha", Dir: "pkg",
		Deps: []manifest.Dependency{{Name: "d"}},
		Pre: slices.Concat(job("pre", listEnv),
			job("pre-fail", "touch one", "touch two", "exit 7", "touch four")),
		Post: job("post", listEnv),
	}
	dep := filepath.Join(".bulge", "deps", "alpha", "d.tgz")
	out := filepath.Join(".bulge", "out", "alpha")
	three := []string{"BULGE_CACHE_DIR", "BULGE_DEPS_DIR", "BULGE_PACKAGE_DIR"}
	type testCase struct {
		name     string
		target   string
		prepare  func(t *testing.T, root string)
		errorHas []string
		names    []string
		files    []string
	}
	remove := func(file string) func(*testing.T, string) {
		return func(t *testing.T, root string) {
			if err := os.RemoveAll(filepath.Join(root, file)); err != nil {
				t.Fatal(err)
			}
		}
	}
	noTarball := []string{"bulge pack", "bulge fetch", "BULGE_PACKAGE=alpha"}
	tests := []testCase{
		{name: "pre", target: "pre", names: three, files: []string{"names"}},
		{name: "post", target: "post", files: []string{"names"},
			names: append(slices.Clone(three), "BULGE_TARBALL")},
		{name: "failed step", target: "pre-fail", errorHas: []string{"step 3"},
			files: []string{"one", "two"}},
		{name: "unknown job", target: "post-x", errorHas: []string{`"post-x"`}},
		{name: "no deps", target: "pre", prepare: remove(dep),
			errorHas: []string{"bulge deps"}},
		{name: "empty out", target: "post",
			prepare: remove(filepath.Join(out, "alpha-1.tgz")), errorHas: noTarball},
		{name: "out is a file", target: "post",
			errorHas: append(slices.Clone(noTarball), "not a directory"),
			prepare: func(t *testing.T, root string) {
				remove(out)(t, root)
				write(t, filepath.Join(root, out), "")
			}},
		{name: "no out", target: "post", prepare: remove(out), errorHas: noTarball},
		{name: "two files", target: "post", errorHas: noTarball,
			prepare: func(t *testing.T, root string) {
				write(t, filepath.Join(root, out, "alpha-2.tgz"), "")
			}},
		{name: "directory", target: "post", errorHas: noTarball,
			prepare: func(t *testing.T, root string) {
				remove(filepath.Join(out, "alpha-1.tgz"))(t, root)
				write(t, filepath.Join(root, out, "dir", "file"), "")
			}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cleanEnv(t)
			for _, key := range []string{"GH_TOKEN", "BULGE_TARGET", "BULGE_TARBALL",
				"BULGE_DEPS"} {
				t.Setenv(key, "outside")
			}
			t.Setenv("OUTSIDE", "seen")
			root := fixture(t, alpha)
			if tt.prepare != nil {
				tt.prepare(t, root)
			}
			err := Target(context.Background(), root, alpha, tt.target)
			if (err != nil) != (len(tt.errorHas) > 0) {
				t.Fatalf("Target() error = %v, want %q", err, tt.errorHas)
			}
			for _, part := range tt.errorHas {
				if !strings.Contains(err.Error(), part) {
					t.Errorf("Target() error = %v, want %q", err, part)
				}
			}
			var files []string
			entries, err := os.ReadDir(filepath.Join(root, "pkg"))
			if err != nil {
				t.Fatal(err)
			}
			for _, entry := range entries {
				files = append(files, entry.Name())
			}
			if !slices.Equal(files, tt.files) {
				t.Errorf("files = %q, want %q", files, tt.files)
			}
			if tt.names != nil {
				if got := lines(t, filepath.Join(root, "pkg", "names")); !slices.Equal(got,
					tt.names) {
					t.Errorf("BULGE_* = %q, want %q", got, tt.names)
				}
			}
		})
	}
}

func TestTarget_container(t *testing.T) {
	// Listed here and not taken from passed, so that a name dropped there is noticed.
	runner := []string{"GITHUB_REF_TYPE", "GITHUB_RUN_NUMBER", "GITHUB_RUN_ATTEMPT",
		"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "SOCKS_PROXY",
		"socks_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"}
	for _, tt := range []struct {
		name     string
		second   string
		set      bool
		relative bool
		wantErr  bool
	}{
		{name: "success", second: "second"},
		{name: "runner variables", second: "second", set: true},
		{name: "relative TMPDIR", second: "second", relative: true},
		{name: "failed step", second: "boom", wantErr: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			cleanEnv(t)
			t.Setenv("GH_TOKEN", "secret-value")
			temp := os.Getenv("TMPDIR")
			fake := fakePodman(t, `[[ ${!#} != boom ]] || exit 3`)
			p := manifest.Package{Name: "alpha", Dir: "pkg",
				Deps: []manifest.Dependency{{Name: "d"}},
				Post: []manifest.Job{{Target: "post", Image: "image",
					Steps: []string{"first", tt.second}}}}
			root := fixture(t, p)
			for _, key := range runner {
				t.Setenv(key, "value") // Registers the restore of the inherited value.
				if !tt.set {
					if err := os.Unsetenv(key); err != nil {
						t.Fatal(err)
					}
				}
			}
			if tt.relative {
				t.Chdir(filepath.Dir(temp))
				t.Setenv("TMPDIR", "."+string(os.PathSeparator)+filepath.Base(temp))
			}
			err := Target(context.Background(), root, p, "post")
			if (err != nil) != tt.wantErr {
				t.Fatalf("Target() error = %v, wantErr %v", err, tt.wantErr)
			}
			pulls, runs := named(t, fake, "pull"), named(t, fake, "run")
			if len(pulls) != 1 || len(runs) != 2 || runs[0] == runs[1] {
				t.Fatalf("pulls: %q; runs: %q", pulls, runs)
			}
			cache := os.Getenv("BULGE_CACHE_DIR")
			var homes []string
			for _, name := range runs {
				argv := lines(t, filepath.Join(fake, "argv-"+name))
				joined := "\n" + strings.Join(argv, "\n") + "\n"
				home := ""
				for _, arg := range argv {
					if dir, ok := strings.CutPrefix(arg, "HOME="); ok {
						home = dir
					}
				}
				homes = append(homes, home)
				want := []string{"--userns=keep-id", "--network=host", "--init", "--rm",
					"--entrypoint\nbash", "--volume\n" + root + ":" + root,
					"--volume\n" + cache + ":" + cache, "--volume\n" + home + ":" + home,
					"npm_config_cache=" + cache + "/npm", "TMPDIR=" + home,
					"--workdir\n" + filepath.Join(root, "pkg"),
					"BULGE_PACKAGE_DIR=" + filepath.Join(root, "pkg"),
					"BULGE_DEPS_DIR=" + deps.Dir(root, p), "BULGE_CACHE_DIR=" + cache,
					"BULGE_TARBALL=" + filepath.Join(p.OutDir(root), "alpha-1.tgz")}
				for _, part := range want {
					if !strings.Contains(joined, "\n"+part+"\n") {
						t.Errorf("no %q in %q", part, argv)
					}
				}
				if !filepath.IsAbs(home) || filepath.Dir(home) != temp {
					t.Errorf("HOME = %q, want an absolute path in %q", home, temp)
				}
				for _, key := range runner {
					if strings.Contains(joined, "\n--env\n"+key+"\n") != tt.set ||
						strings.Contains(joined, "\n"+key+"=") {
						t.Errorf("%s, set %v: %q", key, tt.set, argv)
					}
				}
				if strings.Contains(joined, "GH_TOKEN") || strings.Contains(joined, "secret-value") {
					t.Errorf("the token is passed: %q", argv)
				}
			}
			if homes[0] == "" || homes[0] != homes[1] {
				t.Errorf("HOME: %q", homes)
			}
			if left, err := os.ReadDir(temp); err != nil || len(left) != 0 {
				t.Errorf("temporary directories are left: %v, %v", left, err)
			}
		})
	}
}

func TestTarget_readOnlyLeftovers(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root removes the entries of a directory without write access")
	}
	cleanEnv(t)
	temp := os.Getenv("TMPDIR")
	outside := t.TempDir()
	if err := os.Chmod(outside, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OUTSIDE", outside)
	fakePodman(t, `for arg in "$@"; do [[ $arg != HOME=* ]] || home=${arg#HOME=}; done
mkdir -p "$home/read-only/locked"
touch "$home/read-only/file" "$home/read-only/locked/file"
ln -s "$OUTSIDE" "$home/link"
chmod 0000 "$home/read-only/locked"
chmod 0555 "$home/read-only"`)
	p := manifest.Package{Name: "alpha", Dir: "pkg",
		Pre: []manifest.Job{{Target: "pre", Image: "image", Steps: []string{"step"}}}}
	if err := Target(context.Background(), fixture(t, p), p, "pre"); err != nil {
		t.Errorf("Target() error = %v", err)
	}
	if left, err := os.ReadDir(temp); err != nil || len(left) != 0 {
		t.Errorf("temporary directories are left: %v, %v", left, err)
	}
	info, err := os.Stat(outside)
	if err != nil {
		t.Fatal(err)
	}
	if mode := info.Mode().Perm(); mode != 0o500 {
		t.Errorf("mode of the linked directory = %o, want 500", mode)
	}
}
