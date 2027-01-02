package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
)

// releaseRepo is a repository with one package, an outputs file and a fake GitHub that
// creates releases with ID 7.
type releaseRepo struct {
	root, output string
	requests     atomic.Int32
	// published is the release that the server finds by the tag of the package.
	published string
	// changes lists the requests that create or change releases.
	changes []string
}

func newReleaseRepo(t *testing.T, env map[string]string) *releaseRepo {
	t.Helper()
	repo := &releaseRepo{output: filepath.Join(t.TempDir(), "output")}
	values := map[string]string{
		"BULGE_ASSET": "", "BULGE_DRY_RUN": "", "BULGE_MODE": "", "BULGE_PACKAGE": "alpha",
		"BULGE_PACKAGES": "", "BULGE_RELEASE_ID": "", "GH_TOKEN": "fake-token-428",
		"GITHUB_ACTIONS": "", "GITHUB_EVENT_NAME": "", "GITHUB_HEAD_REF": "",
		"GITHUB_OUTPUT": repo.output, "GITHUB_REF_NAME": "topic",
		"GITHUB_REF_TYPE": "branch", "GITHUB_REPOSITORY": "o/n",
		"GITHUB_RUN_ATTEMPT": "1", "GITHUB_RUN_NUMBER": "42",
		"LLM_URL": "", "LLM_NAME": "", "LLM_KEY": "",
		"SEARCH_MCP_URL": "", "SEARCH_MCP_KEY": "",
		"FETCH_MCP_URL": "", "FETCH_MCP_KEY": "",
		"NOTES_EXTENSIONS": "", "NOTES_IMAGE": "", "NOTES_TIMEOUT": "",
	}
	for name, value := range env {
		values[name] = value
	}
	for name, value := range values {
		t.Setenv(name, value)
	}
	repo.root = gitRepo(t, map[string]string{
		"alpha/package.json": `{"version":"1.2.3"}`,
		"alpha/build.yaml":   "image: img\ntests:\n  pre:\n    steps: [a]\n",
	})
	for _, args := range [][]string{{"add", "-A"}, {"-c", "user.name=Test", "-c",
		"user.email=test@example.com", "commit", "-qm", "initial"}} {
		command := exec.Command("git", append([]string{"-C", repo.root}, args...)...)
		if out, err := command.CombinedOutput(); err != nil {
			t.Fatalf("git %q: %v: %s", args, err, out)
		}
	}
	if err := os.WriteFile(repo.output, []byte("sentinel\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	repo.serve(t)
	return repo
}

// serve sends every HTTPS connection of new clients to a fake GitHub.
func (repo *releaseRepo) serve(t *testing.T) {
	t.Helper()
	var name, data string
	const release = `{"id":7,"assets":[]}`
	mux := http.NewServeMux()
	mux.HandleFunc("GET /repos/o/n/releases", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "[]")
	})
	mux.HandleFunc("POST /repos/o/n/releases", func(w http.ResponseWriter,
		_ *http.Request) {
		_, _ = io.WriteString(w, release)
	})
	mux.HandleFunc("GET /repos/o/n/releases/tags/alpha-v1.2.3", func(w http.ResponseWriter,
		r *http.Request) {
		if repo.published == "" {
			http.NotFound(w, r)
			return
		}
		_, _ = io.WriteString(w, repo.published)
	})
	mux.HandleFunc("PATCH /repos/o/n/releases/{id}", func(w http.ResponseWriter,
		_ *http.Request) {
		_, _ = io.WriteString(w, repo.published)
	})
	mux.HandleFunc("GET /repos/o/n/releases/7", func(w http.ResponseWriter,
		_ *http.Request) {
		_, _ = io.WriteString(w, `{"id":7,"assets":[{"name":"`+name+`",`+
			`"url":"https://api.github.com/repos/o/n/releases/assets/8"}]}`)
	})
	mux.HandleFunc("GET /repos/o/n/releases/7/assets", func(w http.ResponseWriter,
		_ *http.Request) {
		_, _ = io.WriteString(w, "[]")
	})
	mux.HandleFunc("POST /repos/o/n/releases/7/assets", func(w http.ResponseWriter,
		r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
		}
		name, data = r.URL.Query().Get("name"), string(body)
		_, _ = io.WriteString(w, `{"id":8}`)
	})
	mux.HandleFunc("GET /repos/o/n/releases/assets/8", func(w http.ResponseWriter,
		_ *http.Request) {
		_, _ = io.WriteString(w, data)
	})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter,
		r *http.Request) {
		repo.requests.Add(1)
		if r.Method != http.MethodGet && !strings.Contains(r.URL.Path, "/assets") {
			body, err := io.ReadAll(r.Body)
			if err != nil {
				t.Error(err)
			}
			repo.changes = append(repo.changes, r.Method+" "+r.URL.Path+" "+string(body))
		}
		mux.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	transport := original.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialTLSContext = func(ctx context.Context, network, _ string) (
		net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, server.Listener.Addr().String())
	}
	http.DefaultTransport = transport
}

// tarball puts a built file where the upload looks for it.
func (repo *releaseRepo) tarball(t *testing.T, name, data string) {
	t.Helper()
	dir := filepath.Join(repo.root, ".bulge", "out", "alpha")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
}

func (repo *releaseRepo) outputs(t *testing.T) string {
	t.Helper()
	data, err := os.ReadFile(repo.output)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func Test_runEnsureRelease(t *testing.T) {
	tag := map[string]string{"BULGE_MODE": "release", "GITHUB_REF_TYPE": "tag",
		"GITHUB_REF_NAME": "alpha-v1.2.3"}
	wrongTag := map[string]string{"BULGE_MODE": "release", "GITHUB_REF_TYPE": "tag",
		"GITHUB_REF_NAME": "alpha-v9.0.0"}
	const draft = `POST /repos/o/n/releases {"body":"branch [topic] build from recent ` +
		`commit","draft":true,"name":"branch [topic] binaries","tag_name":"v999"}`
	const body = `"body":"## Package\nalpha 1.2.3\n## First release\nThis is the first ` +
		`release of the package.\n\nGenerated without LLM release notes."`
	const created = `POST /repos/o/n/releases {` + body + `,"draft":false,` +
		`"name":"alpha-v1.2.3","tag_name":"alpha-v1.2.3"}`
	const updated = `PATCH /repos/o/n/releases/5 {` + body + `,"name":"alpha-v1.2.3"}`
	tests := []struct {
		name      string
		env       map[string]string
		published string
		want      string
		changes   []string
		wantErr   bool
	}{
		{name: "draft", want: "sentinel\nrelease_id=7\n", changes: []string{draft}},
		{name: "release of a tag", env: tag, want: "sentinel\nrelease_id=7\n",
			changes: []string{created}},
		{name: "published release of a tag", env: tag,
			published: `{"id":5,"tag_name":"alpha-v1.2.3","name":"old","body":"text"}`,
			want:      "sentinel\nrelease_id=5\n", changes: []string{updated}},
		{name: "wrong tag", env: wrongTag, want: "sentinel\n", wantErr: true},
		{name: "wrong mode", env: map[string]string{"BULGE_MODE": "x"}, want: "sentinel\n",
			wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			repo := newReleaseRepo(t, tt.env)
			repo.published = tt.published
			err := runEnsureRelease(t.Context(), repo.root)
			if (err != nil) != tt.wantErr {
				t.Fatalf("runEnsureRelease() error = %v, wantErr %v", err, tt.wantErr)
			}
			if got := repo.outputs(t); got != tt.want {
				t.Errorf("outputs = %q, want %q", got, tt.want)
			}
			if !slices.Equal(repo.changes, tt.changes) {
				t.Errorf("changes = %q, want %q", repo.changes, tt.changes)
			}
			if n := repo.requests.Load(); tt.wantErr && n != 0 {
				t.Errorf("requests = %d", n)
			}
		})
	}
}

func Test_runUpload(t *testing.T) {
	tests := []struct {
		name, file, want string
		env              map[string]string
		wantErr          bool
	}{
		{name: "draft", file: "alpha-1_2_3-dev_42_1.tgz",
			want: "sentinel\nasset=alpha-1_2_3-dev_42_1.tgz\n"},
		{name: "release", file: "alpha-1_2_3.tgz",
			env:  map[string]string{"BULGE_MODE": "release"},
			want: "sentinel\nasset=alpha-1_2_3.tgz\n"},
		{name: "unknown package", file: "alpha-1_2_3-dev_42_1.tgz",
			env: map[string]string{"BULGE_PACKAGE": "beta"}, want: "sentinel\n",
			wantErr: true},
		{name: "wrong mode", file: "alpha-1_2_3-dev_42_1.tgz",
			env: map[string]string{"BULGE_MODE": "x"}, want: "sentinel\n", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			env := map[string]string{"BULGE_RELEASE_ID": "7"}
			for name, value := range tt.env {
				env[name] = value
			}
			repo := newReleaseRepo(t, env)
			repo.tarball(t, tt.file, "data")
			err := runUpload(t.Context(), repo.root)
			if (err != nil) != tt.wantErr {
				t.Fatalf("runUpload() error = %v, wantErr %v", err, tt.wantErr)
			}
			if got := repo.outputs(t); got != tt.want {
				t.Errorf("outputs = %q, want %q", got, tt.want)
			}
			if n := repo.requests.Load(); tt.wantErr && n != 0 {
				t.Errorf("requests = %d", n)
			}
		})
	}
}

func Test_runFetch(t *testing.T) {
	tests := []struct {
		name string
		env  map[string]string
	}{
		{name: "release mode", env: map[string]string{"BULGE_MODE": "release"}},
		{name: "wrong mode", env: map[string]string{"BULGE_MODE": "x"}},
		{name: "unknown package", env: map[string]string{"BULGE_PACKAGE": "beta"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			env := map[string]string{"BULGE_RELEASE_ID": "7",
				"BULGE_ASSET": "alpha-1_2_3-dev_42_1.tgz"}
			for name, value := range tt.env {
				env[name] = value
			}
			repo := newReleaseRepo(t, env)
			if err := runFetch(t.Context(), repo.root); err == nil {
				t.Error("runFetch() succeeded")
			}
			if n := repo.requests.Load(); n != 0 {
				t.Errorf("requests = %d", n)
			}
		})
	}
}

// The outputs of one command are the inputs of the next, as in a workflow.
func Test_releaseChain(t *testing.T) {
	repo := newReleaseRepo(t, nil)
	if err := runEnsureRelease(t.Context(), repo.root); err != nil {
		t.Fatal(err)
	}
	id, ok := strings.CutPrefix(repo.outputs(t), "sentinel\nrelease_id=")
	if !ok {
		t.Fatalf("outputs = %q", repo.outputs(t))
	}
	t.Setenv("BULGE_RELEASE_ID", strings.TrimSuffix(id, "\n"))
	repo.tarball(t, "alpha-1_2_3-dev_42_1.tgz", "tarball bytes")
	if err := runUpload(t.Context(), repo.root); err != nil {
		t.Fatal(err)
	}
	_, asset, ok := strings.Cut(repo.outputs(t), "\nasset=")
	if !ok {
		t.Fatalf("outputs = %q", repo.outputs(t))
	}
	asset = strings.TrimSuffix(asset, "\n")
	t.Setenv("BULGE_ASSET", asset)
	dir := filepath.Join(repo.root, ".bulge", "out", "alpha")
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if err := runFetch(t.Context(), repo.root); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(dir, asset))
	if err != nil || string(data) != "tarball bytes" {
		t.Errorf("fetched %q, %v", data, err)
	}
}

func Test_releaseChain_dryRun(t *testing.T) {
	repo := newReleaseRepo(t, map[string]string{"BULGE_DRY_RUN": "1", "GH_TOKEN": ""})
	stderr, err := os.Create(filepath.Join(t.TempDir(), "stderr"))
	if err != nil {
		t.Fatal(err)
	}
	original := os.Stderr
	t.Cleanup(func() { os.Stderr = original })
	os.Stderr = stderr
	for _, command := range []func(context.Context, string) error{runEnsureRelease,
		runUpload, runFetch} {
		if err := command(t.Context(), repo.root); err != nil {
			t.Fatal(err)
		}
	}
	printed, err := os.ReadFile(stderr.Name())
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSuffix(string(printed), "\n"), "\n")
	want := []string{"dry-run: ensure release ", "dry-run: upload asset ",
		"dry-run: fetch asset "}
	if len(lines) != len(want) {
		t.Fatalf("stderr = %q", printed)
	}
	for i, prefix := range want {
		if !strings.HasPrefix(lines[i], prefix) {
			t.Errorf("line %d = %q, want %q", i, lines[i], prefix)
		}
	}
	if got := repo.outputs(t); got != "sentinel\n" {
		t.Errorf("outputs = %q", got)
	}
	if n := repo.requests.Load(); n != 0 {
		t.Errorf("requests = %d", n)
	}
}
