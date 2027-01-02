package release

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"

	"github.com/megalomania428/harness/golang/internal/manifest"
)

// Names of the tarball of the current run and of its earlier attempt.
const (
	tarball = "alpha-1_2_3-dev_42_2.tgz"
	earlier = "alpha-1_2_3-dev_42_1.tgz"
)

var alpha = manifest.Package{Name: "alpha", Version: "1.2.3"}

func put(t *testing.T, path, data string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
}

func names(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var found []string
	for _, entry := range entries {
		found = append(found, entry.Name())
	}
	return found
}

func TestPublisher_Upload(t *testing.T) {
	kept := []string{tarball + ".sig=sig", "other.tgz=kept"}
	replaced := []string{tarball + "=new tarball", tarball + ".sig=sig", "other.tgz=kept"}
	slices.Sort(replaced)
	tests := []struct {
		name    string
		prepare func(*fakeGitHub)
		posts   int
		wantErr bool
	}{
		{name: "replaces the asset of the same name", posts: 1},
		{name: "502 after a stored part", posts: 2,
			prepare: func(f *fakeGitHub) { f.partial = 1 }},
		{name: "lost reply", posts: 2, prepare: func(f *fakeGitHub) { f.lose = 1 }},
		{name: "502 forever", posts: 4, wantErr: true,
			prepare: func(f *fakeGitHub) { f.refuse = true }},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			setEnv(t, map[string]string{"BULGE_RELEASE_ID": "1"})
			fake := serve(t)
			release := fake.add(&fakeRelease{Tag: "v999", Draft: true})
			fake.store(release, tarball, "old")
			fake.store(release, "other.tgz", "kept")
			fake.store(release, tarball+".sig", "sig")
			if tt.prepare != nil {
				tt.prepare(fake)
			}
			dir := t.TempDir()
			put(t, filepath.Join(dir, tarball), "new tarball")
			err := publisher(t, &fake.log).Upload(t.Context(), dir, tarball)
			fake.wantAction(t, "upload asset repo=o/n release=1 path="+
				filepath.Join(dir, tarball))
			if (err != nil) != tt.wantErr {
				t.Fatalf("Upload() error = %v, wantErr %v", err, tt.wantErr)
			}
			if got := fake.count(http.MethodPost); got != tt.posts {
				t.Errorf("uploads = %d, want %d: %v", got, tt.posts, fake.requests)
			}
			want := replaced
			if tt.wantErr {
				want = kept
				if strings.Contains(err.Error(), token) {
					t.Errorf("the token is printed: %v", err)
				}
			}
			if got := fake.files(); !slices.Equal(got, want) {
				t.Errorf("assets = %v, want %v", got, want)
			}
		})
	}
}

func TestPublisher_Upload_refused(t *testing.T) {
	file := func(name string) func(*testing.T, string) {
		return func(t *testing.T, dir string) { put(t, filepath.Join(dir, name), "x") }
	}
	tests := []struct {
		name, id string
		prepare  func(*testing.T, string)
	}{
		{name: "empty directory", id: "1", prepare: func(t *testing.T, dir string) {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}},
		{name: "no directory", id: "1", prepare: func(*testing.T, string) {}},
		{name: "two files", id: "1", prepare: func(t *testing.T, dir string) {
			file(tarball)(t, dir)
			file("other.tgz")(t, dir)
		}},
		{name: "foreign name", id: "1", prepare: file("beta.tgz")},
		{name: "earlier attempt", id: "1", prepare: file(earlier)},
		{name: "a directory", id: "1", prepare: file(filepath.Join(tarball, "x"))},
		{name: "a link", id: "1", prepare: func(t *testing.T, dir string) {
			target := filepath.Join(t.TempDir(), tarball)
			put(t, target, "x")
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(target, filepath.Join(dir, tarball)); err != nil {
				t.Fatal(err)
			}
		}},
		{name: "no ID", prepare: file(tarball)},
		{name: "zero ID", id: "0", prepare: file(tarball)},
		{name: "negative ID", id: "-1", prepare: file(tarball)},
		{name: "leading zero in the ID", id: "01", prepare: file(tarball)},
		{name: "text ID", id: "x", prepare: file(tarball)},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			setEnv(t, map[string]string{"BULGE_RELEASE_ID": tt.id})
			fake := serve(t)
			dir := filepath.Join(t.TempDir(), "out")
			tt.prepare(t, dir)
			if err := publisher(t, io.Discard).Upload(t.Context(), dir, tarball); err == nil {
				t.Error("Upload() succeeded")
			}
			if n := fake.count(""); n != 0 {
				t.Errorf("requests = %d", n)
			}
		})
	}
}

func TestPublisher_Upload_dryRun(t *testing.T) {
	tests := []struct {
		name, id, file, token string
		wantErr               bool
	}{
		{name: "no directory and no ID"},
		{name: "built tarball", id: "7", file: tarball},
		{name: "built tarball with a token", id: "7", file: tarball, token: token},
		{name: "foreign file", file: "beta.tgz", wantErr: true},
		{name: "bad ID", id: "0", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			setEnv(t, map[string]string{"BULGE_DRY_RUN": "1", "GH_TOKEN": tt.token,
				"BULGE_RELEASE_ID": tt.id})
			fake := serve(t)
			dir := filepath.Join(t.TempDir(), "out")
			if tt.file != "" {
				put(t, filepath.Join(dir, tt.file), "x")
			}
			var log strings.Builder
			err := publisher(t, &log).Upload(t.Context(), dir, tarball)
			if (err != nil) != tt.wantErr {
				t.Fatalf("Upload() error = %v, wantErr %v", err, tt.wantErr)
			}
			if !tt.wantErr && !strings.HasPrefix(log.String(), "dry-run: upload asset") {
				t.Errorf("log = %q", log.String())
			}
			if n := fake.count(""); n != 0 {
				t.Errorf("requests = %d", n)
			}
		})
	}
}

// fetchDraft is a fake draft with one asset and a directory with an earlier file.
func fetchDraft(t *testing.T, env map[string]string, asset string) (*fakeGitHub,
	string) {
	t.Helper()
	values := map[string]string{"BULGE_RELEASE_ID": "1", "BULGE_ASSET": asset}
	for name, value := range env {
		values[name] = value
	}
	setEnv(t, values)
	fake := serve(t)
	release := fake.add(&fakeRelease{Tag: "v999", Draft: true})
	if asset != "" {
		fake.store(release, asset, "tarball content")
	}
	dir := filepath.Join(t.TempDir(), "out")
	put(t, filepath.Join(dir, "stale.tgz"), "stale")
	return fake, dir
}

func TestPublisher_Fetch(t *testing.T) {
	noRun := map[string]string{"GITHUB_RUN_NUMBER": "", "GITHUB_RUN_ATTEMPT": ""}
	tests := []struct {
		name, asset string
		env         map[string]string
	}{
		{name: "by the ID", asset: tarball},
		{name: "attempt of the build", asset: earlier},
		{name: "without a run", asset: "alpha-1_2_3-dev_0_0.tgz", env: noRun},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			fake, dir := fetchDraft(t, tt.env, tt.asset)
			if err := publisher(t, &fake.log).Fetch(t.Context(), alpha, dir); err != nil {
				t.Fatal(err)
			}
			fake.wantAction(t, "fetch asset repo=o/n release=1 name="+tt.asset+" dir="+dir)
			if got := names(t, dir); !slices.Equal(got, []string{tt.asset}) {
				t.Fatalf("files = %v", got)
			}
			path := filepath.Join(dir, tt.asset)
			data, err := os.ReadFile(path)
			if err != nil || string(data) != "tarball content" {
				t.Errorf("content = %q, %v", data, err)
			}
			info, err := os.Stat(path)
			if err != nil || info.Mode().Perm() != 0o644 {
				t.Errorf("mode = %v, %v", info.Mode(), err)
			}
			if fake.count("GET /repos/o/n/releases/1") != 1 {
				t.Errorf("requests = %v", fake.requests)
			}
		})
	}
}

// fileContext reports a cancellation as soon as the downloaded file is in place.
type fileContext struct {
	context.Context
	path string
}

func (c fileContext) Err() error {
	if _, err := os.Stat(c.path); err == nil {
		return context.Canceled
	}
	return nil
}

// truncated sends a part of the body that it announced.
func truncated(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Length", "100")
	_, _ = io.WriteString(w, "part")
}

// cancelDuringBody cancels the download after a part of the body.
func cancelDuringBody(cancel context.CancelFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		truncated(w, r)
		w.(http.Flusher).Flush()
		cancel()
		<-r.Context().Done()
	}
}

func TestPublisher_Fetch_failure(t *testing.T) {
	tests := []struct {
		name    string
		prepare func(t *testing.T, fake *fakeGitHub, dir string) context.Context
		want    string
	}{
		{name: "no asset", want: "not found",
			prepare: func(t *testing.T, fake *fakeGitHub, _ string) context.Context {
				fake.releases[0].Assets = nil
				return t.Context()
			}},
		{name: "broken body", want: "EOF",
			prepare: func(t *testing.T, fake *fakeGitHub, _ string) context.Context {
				fake.download = truncated
				return t.Context()
			}},
		{name: "canceled during the body", want: "context canceled",
			prepare: func(t *testing.T, fake *fakeGitHub, _ string) context.Context {
				ctx, cancel := context.WithCancel(t.Context())
				t.Cleanup(cancel)
				fake.download = cancelDuringBody(cancel)
				return ctx
			}},
		{name: "canceled after the file", want: "context canceled",
			prepare: func(_ *testing.T, _ *fakeGitHub, dir string) context.Context {
				return fileContext{context.Background(), filepath.Join(dir, tarball)}
			}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			fake, dir := fetchDraft(t, nil, tarball)
			ctx := tt.prepare(t, fake, dir)
			err := publisher(t, io.Discard).Fetch(ctx, alpha, dir)
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("Fetch() error = %v, want %q", err, tt.want)
			}
			if _, err := os.Stat(dir); !os.IsNotExist(err) {
				t.Errorf("the directory stays: %v", err)
			}
		})
	}
}

func TestPublisher_Fetch_removalFailure(t *testing.T) {
	fake, dir := fetchDraft(t, nil, tarball)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	interrupt := cancelDuringBody(cancel)
	fake.download = func(w http.ResponseWriter, r *http.Request) {
		// A file in place of the parent stops the removal even for root.
		parent := filepath.Dir(dir)
		if err := os.Rename(parent, parent+".moved"); err != nil {
			t.Error(err)
		}
		if err := os.WriteFile(parent, nil, 0o600); err != nil {
			t.Error(err)
		}
		interrupt(w, r)
	}
	err := publisher(t, io.Discard).Fetch(ctx, alpha, dir)
	if err == nil || !strings.Contains(err.Error(), "context canceled") {
		t.Fatalf("Fetch() error = %v, want the cancellation", err)
	}
	// The main error is only text, so a path error can come from the removal alone.
	var removal *fs.PathError
	if !errors.As(err, &removal) || removal.Path != dir ||
		!errors.Is(removal, syscall.ENOTDIR) {
		t.Errorf("Fetch() error = %v, want the failed removal of %s", err, dir)
	}
}

func TestPublisher_Fetch_logError(t *testing.T) {
	fake, dir := fetchDraft(t, nil, tarball)
	failure := errors.New("no space left")
	err := publisher(t, failingWriter{failure}).Fetch(t.Context(), alpha, dir)
	if !errors.Is(err, failure) {
		t.Errorf("Fetch() error = %v, want %v", err, failure)
	}
	if n := fake.count(""); n != 0 {
		t.Errorf("requests = %d", n)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Errorf("the directory stays: %v", err)
	}
}

func TestPublisher_Fetch_refused(t *testing.T) {
	type refusal struct{ name, asset, id, variable string }
	tests := []refusal{
		{name: "empty ID", asset: tarball, variable: "BULGE_RELEASE_ID"},
		{name: "zero ID", asset: tarball, id: "0", variable: "BULGE_RELEASE_ID"},
		{name: "text ID", asset: tarball, id: "x", variable: "BULGE_RELEASE_ID"},
	}
	for _, asset := range []string{"beta-1_2_3-dev_42_1.tgz", "alpha-1_2_4-dev_42_1.tgz",
		"alpha-1_2_3-dev_43_1.tgz", "alpha-1_2_3.tgz", "alpha-1_2_3-dev_42_01.tgz",
		"../" + earlier, ""} {
		tests = append(tests, refusal{asset, asset, "1", "BULGE_ASSET"})
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			fake, dir := fetchDraft(t, map[string]string{"BULGE_ASSET": tt.asset,
				"BULGE_RELEASE_ID": tt.id}, "")
			err := publisher(t, io.Discard).Fetch(t.Context(), alpha, dir)
			if err == nil || !strings.Contains(err.Error(), tt.variable) {
				t.Errorf("Fetch() error = %v", err)
			}
			data, err := os.ReadFile(filepath.Join(dir, "stale.tgz"))
			if err != nil || string(data) != "stale" {
				t.Errorf("the earlier file = %q, %v", data, err)
			}
			if n := fake.count(""); n != 0 {
				t.Errorf("requests = %d", n)
			}
		})
	}
}

func TestPublisher_Fetch_dryRun(t *testing.T) {
	tests := []struct {
		name, asset, token string
		want               []string
		wantErr            bool
	}{
		{name: "no name and ID",
			want: []string{"dry-run: fetch asset", "name=<asset>", "release=<release-id>"}},
		{name: "with a token", asset: tarball, token: token,
			want: []string{"dry-run: fetch asset", "name=" + tarball}},
		{name: "wrong name", asset: "beta.tgz", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			fake, dir := fetchDraft(t, map[string]string{"BULGE_DRY_RUN": "1",
				"GH_TOKEN": tt.token, "BULGE_RELEASE_ID": "", "BULGE_ASSET": tt.asset}, "")
			var log strings.Builder
			err := publisher(t, &log).Fetch(t.Context(), alpha, dir)
			if (err != nil) != tt.wantErr {
				t.Fatalf("Fetch() error = %v, wantErr %v", err, tt.wantErr)
			}
			for _, want := range tt.want {
				if !strings.Contains(log.String(), want) {
					t.Errorf("log without %q: %s", want, log.String())
				}
			}
			if _, err := fs.Stat(os.DirFS(dir), "stale.tgz"); err != nil {
				t.Errorf("the earlier file: %v", err)
			}
			if n := fake.count(""); n != 0 {
				t.Errorf("requests = %d", n)
			}
		})
	}
}
