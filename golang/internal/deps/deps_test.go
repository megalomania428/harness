package deps

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	ci "github.com/megalomania428/go-lib-ci"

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
}

// releases serves one asset per tag; its content is the tag and the asset name. A
// status other than 200 answers every request.
func releases(t *testing.T, status int, assets map[string]string,
) (hits *atomic.Int32, authorization *atomic.Value) {
	t.Helper()
	hits, authorization = &atomic.Int32{}, &atomic.Value{}
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(
		w http.ResponseWriter, r *http.Request,
	) {
		hits.Add(1)
		authorization.Store(r.Header.Get("Authorization"))
		if status != http.StatusOK {
			http.Error(w, "refused", status)
			return
		}
		if tag, ok := strings.CutPrefix(r.URL.Path, "/repos/o/r/releases/tags/"); ok {
			err := json.NewEncoder(w).Encode(map[string]any{"tag_name": tag,
				"assets": []map[string]string{{"name": assets[tag],
					"url": server.URL + "/assets/" + tag + "/" + assets[tag]}}})
			if err != nil {
				t.Error(err)
			}
			return
		}
		_, _ = w.Write([]byte(strings.TrimPrefix(r.URL.Path, "/assets/")))
	}))
	t.Cleanup(server.Close)
	t.Setenv("GITHUB_API_URL", server.URL)
	return hits, authorization
}

func TestFetch(t *testing.T) {
	// The asset of the second dependency is named like the tarball of the first one.
	two := []manifest.Dependency{
		{Name: "a", Repo: "o/r", Tag: "a-v1", Asset: "a-1.tgz"},
		{Name: "b", Repo: "o/r", Tag: "b-v1", Asset: "a.tgz"},
	}
	assets := map[string]string{"a-v1": "a-1.tgz", "b-v1": "a.tgz"}
	tests := []struct {
		name     string
		deps     []manifest.Dependency
		raw      string
		token    string
		status   int
		want     map[string]string
		errorHas string
		hint     bool
	}{
		{name: "two dependencies", deps: two, status: http.StatusOK,
			want: map[string]string{"a.tgz": "a-v1/a-1.tgz", "b.tgz": "b-v1/a.tgz"}},
		{name: "no dependencies", status: http.StatusOK, want: map[string]string{}},
		{name: "bad BULGE_DEPS", deps: two, raw: "null", status: http.StatusOK,
			errorHas: "BULGE_DEPS", want: map[string]string{"old": "old"}},
		{name: "forbidden without token", deps: two, status: http.StatusForbidden,
			errorHas: "a-v1", hint: true, want: map[string]string{}},
		{name: "forbidden with token", deps: two, token: "secret",
			status: http.StatusForbidden, errorHas: "403", want: map[string]string{}},
		{name: "not found without token", deps: two, status: http.StatusNotFound,
			errorHas: "404", want: map[string]string{}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cleanEnv(t)
			hits, authorization := releases(t, tt.status, assets)
			t.Setenv("BULGE_DEPS", tt.raw)
			t.Setenv("GH_TOKEN", tt.token)
			root := t.TempDir()
			p := manifest.Package{Name: "alpha", Deps: tt.deps}
			dir := Dir(root, p)
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "old"), []byte("old"), 0o600); err != nil {
				t.Fatal(err)
			}

			err := Fetch(context.Background(), root, p)
			if tt.errorHas == "" && err != nil {
				t.Fatalf("Fetch() error = %v", err)
			}
			if tt.errorHas != "" {
				if err == nil || !strings.Contains(err.Error(), tt.errorHas) {
					t.Fatalf("Fetch() error = %v, want %q", err, tt.errorHas)
				}
				if strings.Contains(err.Error(), "GH_TOKEN") != tt.hint {
					t.Errorf("GH_TOKEN hint in %v, want %v", err, tt.hint)
				}
			}
			if tt.raw != "" && hits.Load() != 0 {
				t.Errorf("requests: %d", hits.Load())
			}
			if tt.token != "" && authorization.Load() != "Bearer "+tt.token {
				t.Errorf("Authorization = %q", authorization.Load())
			}
			got := map[string]string{}
			entries, err := os.ReadDir(dir)
			if err != nil {
				t.Fatal(err)
			}
			for _, entry := range entries {
				file := filepath.Join(dir, entry.Name())
				data, err := os.ReadFile(file)
				if err != nil {
					t.Fatal(err)
				}
				got[entry.Name()] = string(data)
				info, err := entry.Info()
				if err != nil {
					t.Fatal(err)
				}
				if entry.Name() != "old" && info.Mode().Perm() != 0o644 {
					t.Errorf("%s: mode %v", entry.Name(), info.Mode())
				}
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Errorf("files = %v, want %v", got, tt.want)
			}
			left, err := os.ReadDir(filepath.Dir(dir))
			if err != nil || len(left) != 1 {
				t.Errorf("temporary directories are left: %v, %v", left, err)
			}
		})
	}
}

func TestCheck(t *testing.T) {
	p := manifest.Package{Name: "alpha",
		Deps: []manifest.Dependency{{Name: "a"}, {Name: "b"}}}
	tests := []struct {
		name    string
		files   []string
		dirs    []string
		wantErr bool
	}{
		{name: "all present", files: []string{"a.tgz", "b.tgz"}},
		{name: "missing", files: []string{"a.tgz"}, wantErr: true},
		{name: "directory", files: []string{"a.tgz"}, dirs: []string{"b.tgz"}, wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cleanEnv(t)
			root := t.TempDir()
			for _, dir := range append([]string{""}, tt.dirs...) {
				if err := os.MkdirAll(filepath.Join(Dir(root, p), dir), 0o700); err != nil {
					t.Fatal(err)
				}
			}
			for _, file := range tt.files {
				if err := os.WriteFile(filepath.Join(Dir(root, p), file), nil, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			err := Check(root, p)
			if (err != nil) != tt.wantErr {
				t.Fatalf("Check() error = %v, wantErr %v", err, tt.wantErr)
			}
			if err != nil && (!strings.Contains(err.Error(), "dependency b") ||
				!strings.Contains(err.Error(), "BULGE_PACKAGE=alpha bulge deps")) {
				t.Errorf("Check() error = %v", err)
			}
		})
	}
}

func Test_resolve(t *testing.T) {
	recipe := []manifest.Dependency{
		{Name: "a", Repo: "o/a", Tag: "a-v1", Asset: "a-1.tgz"},
		{Name: "b", Repo: "o/b", Tag: "b-v1", Asset: "b-1.tgz"},
	}
	const (
		a = `{"name":"a","tag":"a-v2","asset":"a-2.tgz"}`
		b = `{"name":"b","tag":"b-v2","asset":"b-2.tgz"}`
	)
	full := "[" + b + "," + a + "]"
	type args struct {
		recipe []manifest.Dependency
		raw    string
	}
	tests := []struct {
		name    string
		args    args
		want    []manifest.Dependency
		wantErr bool
	}{
		{name: "recipe", args: args{recipe, ""}, want: recipe},
		{name: "other order", args: args{recipe, full}, want: []manifest.Dependency{
			{Name: "a", Repo: "o/a", Tag: "a-v2", Asset: "a-2.tgz"},
			{Name: "b", Repo: "o/b", Tag: "b-v2", Asset: "b-2.tgz"},
		}},
		{name: "empty without deps", args: args{nil, "[]"}},
		{name: "spaces", args: args{recipe, " \n "}, wantErr: true},
		{name: "null", args: args{nil, "null"}, wantErr: true},
		{name: "object", args: args{recipe, a}, wantErr: true},
		{name: "second array", args: args{recipe, full + " []"}, wantErr: true},
		{name: "unknown field", args: args{recipe,
			"[" + b + `,{"name":"a","tag":"t","asset":"x","repo":"o/x"}]`}, wantErr: true},
		{name: "empty tag", args: args{recipe,
			"[" + b + `,{"name":"a","tag":"","asset":"x"}]`}, wantErr: true},
		{name: "empty asset", args: args{recipe,
			"[" + b + `,{"name":"a","tag":"t"}]`}, wantErr: true},
		{name: "duplicate", args: args{recipe, "[" + a + "," + b + "," + a + "]"},
			wantErr: true},
		{name: "extra name", args: args{recipe[:1], full}, wantErr: true},
		{name: "missing name", args: args{recipe, "[" + a + "]"}, wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cleanEnv(t)
			before := slices.Clone(tt.args.recipe)
			got, err := resolve(tt.args.recipe, tt.args.raw)
			if (err != nil) != tt.wantErr {
				t.Fatalf("resolve() error = %v, wantErr %v", err, tt.wantErr)
			}
			if len(got) != len(tt.want) || len(got) > 0 && !reflect.DeepEqual(got, tt.want) {
				t.Errorf("resolve() = %v, want %v", got, tt.want)
			}
			if !reflect.DeepEqual(tt.args.recipe, before) {
				t.Errorf("the recipe is changed: %v", tt.args.recipe)
			}
		})
	}
}

func Test_forbidden(t *testing.T) {
	type args struct {
		err error
	}
	tests := []struct {
		name string
		args args
		want bool
	}{
		{"asset text", args{errors.New("download: HTTP 403 Forbidden: limit")}, true},
		{"other status", args{errors.New("download: HTTP 404 Not Found: x")}, false},
		{"API error", args{&ci.GitHubAPIError{StatusCode: http.StatusForbidden}}, true},
		{"API not found", args{&ci.GitHubAPIError{StatusCode: http.StatusNotFound,
			Message: "HTTP 403"}}, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cleanEnv(t)
			if got := forbidden(tt.args.err); got != tt.want {
				t.Errorf("forbidden() = %v, want %v", got, tt.want)
			}
		})
	}
}
