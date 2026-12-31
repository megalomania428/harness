package main

// cspell:ignore NOSYSTEM

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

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

func gitRepo(t *testing.T, files map[string]string) string {
	t.Helper()
	isolateGit(t)
	dir := t.TempDir()
	command := exec.Command("git", "-C", dir, "init", "-q", "-b", "master")
	out, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("git init: %v: %s", err, out)
	}
	for file, content := range files {
		full := filepath.Join(dir, file)
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func Test_runMatrix(t *testing.T) {
	type args struct {
		ctx  context.Context
		root map[string]string
	}
	tests := []struct {
		name    string
		args    args
		names   []string
		wantErr bool
	}{
		{
			name: "one package",
			args: args{context.Background(), map[string]string{
				"alpha/package.json": `{"version":"1.2.3"}`,
				"alpha/build.yaml":   "image: img\ntests:\n  pre:\n    steps: [a]\n",
			}},
			names: []string{"alpha"},
		},
		{name: "no recipes", args: args{ctx: context.Background()}, names: []string{}},
		{
			name: "invalid recipe",
			args: args{context.Background(), map[string]string{
				"alpha/package.json": `{"version":"1.2.3"}`,
				"alpha/build.yaml":   "unknown: true\n",
			}},
			wantErr: true,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			for _, key := range []string{"GITHUB_EVENT_NAME", "BULGE_PACKAGES", "GH_TOKEN",
				"GITHUB_ACTIONS"} {
				t.Setenv(key, "")
			}
			output := filepath.Join(t.TempDir(), "output")
			if err := os.WriteFile(output, []byte("sentinel\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			t.Setenv("GITHUB_OUTPUT", output)
			err := runMatrix(tt.args.ctx, gitRepo(t, tt.args.root))
			if (err != nil) != tt.wantErr {
				t.Fatalf("runMatrix() error = %v, wantErr %v", err, tt.wantErr)
			}
			data, err := os.ReadFile(output)
			if err != nil {
				t.Fatal(err)
			}
			if tt.wantErr {
				if string(data) != "sentinel\n" {
					t.Errorf("output changed on error: %q", data)
				}
				return
			}
			lines := strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
			if len(lines) != 5 || lines[0] != "sentinel" {
				t.Fatalf("lines = %q", lines)
			}
			raw, ok := strings.CutPrefix(lines[1], "packages=")
			var packages struct {
				Include []struct {
					Package string `json:"package"`
				} `json:"include"`
			}
			if !ok || json.Unmarshal([]byte(raw), &packages) != nil {
				t.Fatalf("packages line = %q", lines[1])
			}
			if len(tt.names) == 0 && raw != `{"include":[]}` {
				t.Errorf("empty matrix = %q", raw)
			}
			if len(packages.Include) != len(tt.names) {
				t.Fatalf("packages = %s, want %v", raw, tt.names)
			}
			for i, name := range tt.names {
				if packages.Include[i].Package != name {
					t.Errorf("package %d = %q, want %q", i, packages.Include[i].Package, name)
				}
			}
			want := []string{"has_packages=false", "mode=draft", "tag="}
			if len(tt.names) != 0 {
				want[0] = "has_packages=true"
			}
			if got := strings.Join(lines[2:], "\n"); got != strings.Join(want, "\n") {
				t.Errorf("outputs = %q, want %q", got, want)
			}
		})
	}
}
