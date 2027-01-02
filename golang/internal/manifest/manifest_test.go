package manifest

// cspell:ignore NOSYSTEM

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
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

func gitRepo(t *testing.T) string {
	t.Helper()
	isolateGit(t)
	for _, role := range []string{"AUTHOR", "COMMITTER"} {
		t.Setenv("GIT_"+role+"_NAME", "Test")
		t.Setenv("GIT_"+role+"_EMAIL", "test@example.com")
	}
	dir := t.TempDir()
	git(t, dir, "init", "-q", "-b", "master")
	return dir
}

func pkg(t *testing.T, dir, name string) {
	t.Helper()
	write(t, dir, name+"/package.json", `{"name":"@x/pkg","version":"1.2.3"}`)
	write(t, dir, name+"/build.yaml", "image: img\n")
}

func loaded(dir string) Package {
	return Package{Name: filepath.Base(dir), Dir: dir, Version: "1.2.3",
		NPMName: "@x/pkg", Image: "img"}
}

func TestLoad(t *testing.T) {
	type args struct {
		ctx context.Context
		dir func(*testing.T) string
	}
	// The new recipe is untracked, the other three are not candidates.
	valid := func(t *testing.T) string {
		dir := gitRepo(t)
		write(t, dir, ".gitignore", "/ignored/\n")
		write(t, dir, ".github/workflows/build.yaml", "name: build\n")
		pkg(t, dir, "removed")
		git(t, dir, "add", "-A")
		git(t, dir, "commit", "-qm", "base")
		if err := os.RemoveAll(filepath.Join(dir, "removed")); err != nil {
			t.Fatal(err)
		}
		pkg(t, dir, "ignored")
		pkg(t, dir, "pi")
		return dir
	}
	broken := func(t *testing.T) string {
		dir := gitRepo(t)
		pkg(t, dir, "a/dup")
		pkg(t, dir, "b/dup")
		write(t, dir, "orphan/build.yaml", "image: img\n")
		return dir
	}
	tests := []struct {
		name     string
		args     args
		want     []Package
		wantErr  bool
		mentions []string
	}{
		{
			name: "only the valid new recipe",
			args: args{context.Background(), valid},
			want: []Package{loaded("pi")},
		},
		{
			name:    "orphan and duplicate",
			args:    args{context.Background(), broken},
			want:    []Package{loaded("a/dup")},
			wantErr: true,
			mentions: []string{"a/dup/build.yaml", "b/dup/build.yaml",
				"orphan/build.yaml", "orphan/package.json"},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := Load(tt.args.ctx, tt.args.dir(t))
			if (err != nil) != tt.wantErr {
				t.Fatalf("Load() error = %v, wantErr %v", err, tt.wantErr)
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Errorf("Load() = %v, want %v", got, tt.want)
			}
			for _, mention := range tt.mentions {
				if !strings.Contains(err.Error(), mention) {
					t.Errorf("Load() error = %v, want mention of %s", err, mention)
				}
			}
		})
	}
}

func Test_validVersion(t *testing.T) {
	type args struct {
		version string
	}
	tests := []struct {
		name string
		args args
		want bool
	}{
		{"release", args{"0.1.0"}, true},
		{"release candidate", args{"1.0.0-rc.1"}, true},
		{"device", args{"1.0.0-device"}, true},
		{"dev", args{"1.0.0-dev"}, false},
		{"rc.dev", args{"1.0.0-rc.dev"}, false},
		{"metadata", args{"1.0.0+build"}, false},
		{"leading zero", args{"01.0.0"}, false},
		{"numeric prerelease with zero", args{"1.0.0-01"}, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := validVersion(tt.args.version); got != tt.want {
				t.Errorf("validVersion() = %v, want %v", got, tt.want)
			}
		})
	}
}
