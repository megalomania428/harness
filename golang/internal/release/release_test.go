package release

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	ci "github.com/megalomania428/go-lib-ci"
	"github.com/megalomania428/harness/golang/internal/manifest"
)

const token = "fake-token-428"

// setEnv sets every variable that the code reads, so that the host cannot leak in.
func setEnv(t *testing.T, values map[string]string) {
	t.Helper()
	env := map[string]string{
		"BULGE_ASSET": "", "BULGE_DRY_RUN": "", "BULGE_MODE": "", "BULGE_PACKAGE": "",
		"BULGE_RELEASE_ID": "", "GH_TOKEN": token, "GITHUB_HEAD_REF": "",
		"GITHUB_OUTPUT": "", "GITHUB_REF_NAME": "topic", "GITHUB_REF_TYPE": "branch",
		"GITHUB_REPOSITORY": "o/n", "GITHUB_RUN_ATTEMPT": "2", "GITHUB_RUN_NUMBER": "42",
	}
	for name, value := range values {
		env[name] = value
	}
	for name, value := range env {
		t.Setenv(name, value)
	}
}

type fakeAsset struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
	URL  string `json:"url"`
	data string
}

type fakeRelease struct {
	ID     int64        `json:"id"`
	Tag    string       `json:"tag_name"`
	Name   string       `json:"name"`
	Body   string       `json:"body"`
	Draft  bool         `json:"draft"`
	Assets []*fakeAsset `json:"assets"`
}

// actionLog is a log that the fake server reads while a command writes it.
type actionLog struct {
	mu   sync.Mutex
	text strings.Builder
}

func (l *actionLog) Write(data []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.Write(data)
}

func (l *actionLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.String()
}

// fakeGitHub keeps the releases of the repository o/n.
type fakeGitHub struct {
	t        *testing.T
	url      string
	mu       sync.Mutex
	releases []*fakeRelease
	next     int64
	requests []string
	bodies   []string
	// log may be given to a publisher, logged is its text at the first request.
	log    actionLog
	logged string
	// failure answers every request with this status and a body that echoes the token.
	failure int
	// zeroID returns every created release without its ID.
	zeroID bool
	// partial stores this many truncated uploads and answers 502 to each.
	partial int
	// lose stores this many uploads and drops the reply to each.
	lose int
	// refuse answers every upload with 502.
	refuse bool
	// download replaces the reply with the content of an asset.
	download http.HandlerFunc
}

func (f *fakeGitHub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := strings.TrimPrefix(r.URL.Path, "/repos/o/n/releases")
	parts := strings.Split(strings.TrimPrefix(path, "/"), "/")
	f.mu.Lock()
	if len(f.requests) == 0 {
		f.logged = f.log.String()
	}
	f.requests = append(f.requests, r.Method+" "+r.URL.Path)
	download := f.download
	f.mu.Unlock()
	// A download may block until the client gives up, so it runs without the lock.
	if download != nil && parts[0] == "assets" && r.Method == http.MethodGet {
		download(w, r)
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.Header.Get("Authorization") != "Bearer "+token {
		f.t.Errorf("authorization of %s", r.URL.Path)
	}
	switch {
	case f.failure != 0:
		w.WriteHeader(f.failure)
		_, _ = io.WriteString(w, `{"message":"bad credentials `+token+`"}`)
	case path == "" && r.Method == http.MethodGet:
		f.reply(w, f.releases)
	case path == "" && r.Method == http.MethodPost:
		release := f.add(&fakeRelease{})
		f.decode(r, release)
		if f.zeroID {
			release.ID = 0
		}
		f.reply(w, release)
	case parts[0] == "tags":
		i := slices.IndexFunc(f.releases, func(release *fakeRelease) bool {
			return release.Tag == parts[1] && !release.Draft
		})
		if i < 0 {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		f.reply(w, f.releases[i])
	case parts[0] == "assets":
		f.asset(w, r, parts[1])
	default:
		f.release(w, r, parts)
	}
}

func (f *fakeGitHub) decode(r *http.Request, release *fakeRelease) {
	data, err := io.ReadAll(r.Body)
	if err == nil {
		err = json.Unmarshal(data, release)
	}
	if err != nil {
		f.t.Error(err)
	}
	f.bodies = append(f.bodies, string(data))
}

func (f *fakeGitHub) release(w http.ResponseWriter, r *http.Request, parts []string) {
	id, _ := strconv.ParseInt(parts[0], 10, 64)
	i := slices.IndexFunc(f.releases, func(release *fakeRelease) bool {
		return release.ID == id
	})
	if i < 0 {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	release := f.releases[i]
	switch {
	case len(parts) == 1 && r.Method == http.MethodPatch:
		f.decode(r, release)
		f.reply(w, release)
	case len(parts) == 1:
		f.reply(w, release)
	case r.Method == http.MethodGet:
		f.reply(w, release.Assets)
	case f.refuse:
		w.WriteHeader(http.StatusBadGateway)
		_, _ = io.WriteString(w, "bad gateway "+token)
	default:
		data, err := io.ReadAll(r.Body)
		if err != nil {
			f.t.Error(err)
		}
		name := r.URL.Query().Get("name")
		switch {
		case f.partial > 0:
			f.partial--
			f.store(release, name, string(data[:len(data)/2]))
			w.WriteHeader(http.StatusBadGateway)
		case f.lose > 0:
			f.lose--
			f.store(release, name, string(data))
			panic(http.ErrAbortHandler)
		default:
			f.reply(w, f.store(release, name, string(data)))
		}
	}
}

func (f *fakeGitHub) asset(w http.ResponseWriter, r *http.Request, ref string) {
	id, _ := strconv.ParseInt(ref, 10, 64)
	for _, release := range f.releases {
		for i, asset := range release.Assets {
			if asset.ID != id {
				continue
			}
			if r.Method == http.MethodDelete {
				release.Assets = slices.Delete(release.Assets, i, i+1)
				w.WriteHeader(http.StatusNoContent)
				return
			}
			_, _ = io.WriteString(w, asset.data)
			return
		}
	}
	w.WriteHeader(http.StatusNotFound)
}

func (f *fakeGitHub) add(release *fakeRelease) *fakeRelease {
	f.next++
	release.ID = f.next
	f.releases = append(f.releases, release)
	return release
}

func (f *fakeGitHub) store(release *fakeRelease, name, data string) *fakeAsset {
	f.next++
	asset := &fakeAsset{ID: f.next, Name: name, data: data,
		URL: f.url + "/repos/o/n/releases/assets/" + strconv.FormatInt(f.next, 10)}
	release.Assets = append(release.Assets, asset)
	return asset
}

func (f *fakeGitHub) reply(w http.ResponseWriter, value any) {
	if err := json.NewEncoder(w).Encode(value); err != nil {
		f.t.Error(err)
	}
}

// files lists the assets of the first release as name=content.
func (f *fakeGitHub) files() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var files []string
	for _, asset := range f.releases[0].Assets {
		files = append(files, asset.Name+"="+asset.data)
	}
	slices.Sort(files)
	return files
}

func (f *fakeGitHub) count(prefix string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, request := range f.requests {
		if strings.HasPrefix(request, prefix) {
			n++
		}
	}
	return n
}

// wantAction checks that the action line was in the log before the first request.
func (f *fakeGitHub) wantAction(t *testing.T, line string) {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	if !strings.HasPrefix(f.logged, line+"\n") {
		t.Errorf("log at the first request = %q, want %q", f.logged, line)
	}
}

// serve points the clients of new publishers at a fake server with a short backoff.
func serve(t *testing.T) *fakeGitHub {
	t.Helper()
	fake := &fakeGitHub{t: t}
	server := httptest.NewServer(fake)
	t.Cleanup(server.Close)
	fake.url = server.URL
	original := newGitHubClient
	t.Cleanup(func() { newGitHubClient = original })
	newGitHubClient = func(opts ...ci.GitHubOption) (*ci.GitHubClient, error) {
		return original(append(opts, ci.WithGitHubAPIBaseURL(server.URL),
			ci.WithGitHubUploadBaseURL(server.URL),
			ci.WithGitHubBackoff(ci.BackoffOptions{
				MaxRetriesTime: 200 * time.Millisecond, BackoffInitial: time.Millisecond,
				BackoffStep: time.Millisecond, BackoffStepAttempts: 1,
				BackoffCap: time.Millisecond,
			}))...)
	}
	return fake
}

func publisher(t *testing.T, log io.Writer) *Publisher {
	t.Helper()
	p, err := NewPublisher(log)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestDraft(t *testing.T) {
	draft := func(branch string) Target {
		return Target{Tag: "v999", Draft: true, Name: "branch [" + branch + "] binaries",
			Body: "branch [" + branch + "] build from recent commit"}
	}
	tests := []struct {
		name, head, refName string
		want                Target
		wantErr             bool
	}{
		{name: "the head ref wins", head: "topic", refName: "1/merge", want: draft("topic")},
		{name: "only the ref name", refName: "feature/a", want: draft("feature/a")},
		{name: "no branch", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			setEnv(t, map[string]string{"GITHUB_HEAD_REF": tt.head,
				"GITHUB_REF_NAME": tt.refName})
			got, err := Draft()
			if (err != nil) != tt.wantErr {
				t.Fatalf("Draft() error = %v, wantErr %v", err, tt.wantErr)
			}
			if got != tt.want {
				t.Errorf("Draft() = %+v, want %+v", got, tt.want)
			}
		})
	}
}

func TestTagged(t *testing.T) {
	a := manifest.Package{Name: "a", Version: "1.0.0"}
	ab := manifest.Package{Name: "a-b", Version: "1.0.0"}
	packages := []manifest.Package{a, ab}
	tests := []struct {
		name, kind, tag string
		want            manifest.Package
		wantErr         bool
	}{
		{name: "the short name", kind: "tag", tag: "a-v1.0.0", want: a},
		{name: "the long name", kind: "tag", tag: "a-b-v1.0.0", want: ab},
		{name: "another version", kind: "tag", tag: "a-v1.0.1", wantErr: true},
		{name: "unknown package", kind: "tag", tag: "b-v1.0.0", wantErr: true},
		{name: "a branch", kind: "branch", tag: "a-v1.0.0", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			setEnv(t, map[string]string{"GITHUB_REF_TYPE": tt.kind,
				"GITHUB_REF_NAME": tt.tag})
			got, err := Tagged(packages)
			if (err != nil) != tt.wantErr {
				t.Fatalf("Tagged() error = %v, wantErr %v", err, tt.wantErr)
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Errorf("Tagged() = %+v, want %+v", got, tt.want)
			}
		})
	}
}

func TestDryRun(t *testing.T) {
	tests := []struct {
		value         string
		want, wantErr bool
	}{
		{value: ""},
		{value: "0"},
		{value: "1", want: true},
		{value: "true", wantErr: true},
		{value: "2", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.value, func(t *testing.T) {
			setEnv(t, map[string]string{"BULGE_DRY_RUN": tt.value})
			got, err := DryRun()
			if (err != nil) != tt.wantErr {
				t.Fatalf("DryRun() error = %v, wantErr %v", err, tt.wantErr)
			}
			if got != tt.want {
				t.Errorf("DryRun() = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestNewPublisher(t *testing.T) {
	tests := []struct {
		name, repo, token, dry string
		wantErr                bool
	}{
		{name: "with a token", repo: "o/n", token: token},
		{name: "no name", repo: "o", token: token, wantErr: true},
		{name: "three parts", repo: "o/n/x", token: token, wantErr: true},
		{name: "dots", repo: "o/..", token: token, wantErr: true},
		{name: "no name in a dry run", repo: "o", dry: "1", wantErr: true},
		{name: "three parts in a dry run", repo: "o/n/x", dry: "1", wantErr: true},
		{name: "dots in a dry run", repo: "o/..", dry: "1", wantErr: true},
		{name: "no token", repo: "o/n", wantErr: true},
		{name: "dry run without a token", repo: "o/n", dry: "1"},
		{name: "dry run with a blank token", repo: "o/n", token: "  \n ", dry: "1"},
		{name: "dry run with a token", repo: "o/n", token: token, dry: "1"},
		{name: "two lines in the token", repo: "o/n", token: token + "\nx", wantErr: true},
		{name: "two lines in the token of a dry run", repo: "o/n", token: token + "\nx",
			dry: "1", wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			setEnv(t, map[string]string{"GITHUB_REPOSITORY": tt.repo, "GH_TOKEN": tt.token,
				"BULGE_DRY_RUN": tt.dry})
			got, err := NewPublisher(io.Discard)
			if (err != nil) != tt.wantErr {
				t.Fatalf("NewPublisher() error = %v, wantErr %v", err, tt.wantErr)
			}
			if err != nil && strings.Contains(err.Error(), token) {
				t.Errorf("the token is printed: %v", err)
			}
			if err == nil && (got.DryRun != (tt.dry == "1") || got.repo != tt.repo ||
				(got.client == nil) != (strings.TrimSpace(tt.token) == "")) {
				t.Errorf("NewPublisher() = %+v", got)
			}
		})
	}
}

type failingWriter struct{ err error }

func (w failingWriter) Write([]byte) (int, error) { return 0, w.err }

func TestPublisher_Ensure(t *testing.T) {
	draft := Target{Tag: "v999", Draft: true, Name: "branch [b]", Body: "from b"}
	tagged := Target{Tag: "a-v1.0.0", Name: "a-v1.0.0"}
	old := func(tag string, isDraft bool) *fakeRelease {
		return &fakeRelease{Tag: tag, Draft: isDraft, Name: "old", Body: "old text"}
	}
	tests := []struct {
		name     string
		existing *fakeRelease
		target   Target
		want     int64
		releases []fakeRelease
	}{
		{name: "new draft", target: draft, want: 1, releases: []fakeRelease{
			{ID: 1, Tag: "v999", Draft: true, Name: "branch [b]", Body: "from b"}}},
		{name: "existing draft", existing: old("v999", true), target: draft, want: 1,
			releases: []fakeRelease{
				{ID: 1, Tag: "v999", Draft: true, Name: "branch [b]", Body: "from b"}}},
		{name: "new release", target: tagged, want: 1, releases: []fakeRelease{
			{ID: 1, Tag: "a-v1.0.0", Name: "a-v1.0.0"}}},
		{name: "existing release keeps its text", existing: old("a-v1.0.0", false),
			target: tagged, want: 1, releases: []fakeRelease{
				{ID: 1, Tag: "a-v1.0.0", Name: "a-v1.0.0", Body: "old text"}}},
		{name: "a draft of the same tag stays", existing: old("a-v1.0.0", true),
			target: tagged, want: 2, releases: []fakeRelease{
				{ID: 1, Tag: "a-v1.0.0", Draft: true, Name: "old", Body: "old text"},
				{ID: 2, Tag: "a-v1.0.0", Name: "a-v1.0.0"}}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			setEnv(t, nil)
			fake := serve(t)
			if tt.existing != nil {
				fake.add(tt.existing)
			}
			got, err := publisher(t, &fake.log).Ensure(t.Context(), tt.target)
			if err != nil || got != tt.want {
				t.Fatalf("Ensure() = %d, %v, want %d", got, err, tt.want)
			}
			fake.wantAction(t, fmt.Sprintf(
				"ensure release repo=o/n tag=%s draft=%t name=%q body=%q",
				tt.target.Tag, tt.target.Draft, tt.target.Name, tt.target.Body))
			releases := make([]fakeRelease, 0, len(fake.releases))
			for _, release := range fake.releases {
				releases = append(releases, *release)
			}
			if !reflect.DeepEqual(releases, tt.releases) {
				t.Errorf("releases = %+v, want %+v", releases, tt.releases)
			}
			if tt.target.Body == "" &&
				slices.ContainsFunc(fake.bodies, func(body string) bool {
					return strings.Contains(body, `"body"`)
				}) {
				t.Errorf("a request carries a body: %q", fake.bodies)
			}
		})
	}
}

func TestPublisher_Ensure_zeroID(t *testing.T) {
	setEnv(t, nil)
	fake := serve(t)
	fake.zeroID = true
	_, err := publisher(t, io.Discard).Ensure(t.Context(),
		Target{Tag: "a-v1.0.0", Name: "a-v1.0.0"})
	if err == nil || !strings.Contains(err.Error(), "release ID 0") {
		t.Errorf("Ensure() error = %v", err)
	}
}

func TestPublisher_hidesToken(t *testing.T) {
	ensure := func(ctx context.Context, p *Publisher, _ string) error {
		_, err := p.Ensure(ctx, Target{Tag: "v999", Draft: true})
		return err
	}
	upload := func(ctx context.Context, p *Publisher, dir string) error {
		return p.Upload(ctx, dir, tarball)
	}
	fetch := func(ctx context.Context, p *Publisher, dir string) error {
		return p.Fetch(ctx, alpha, dir)
	}
	tests := []struct {
		name    string
		status  int
		call    func(context.Context, *Publisher, string) error
		removes bool
	}{
		{name: "refused ensure", status: http.StatusUnprocessableEntity, call: ensure},
		{name: "retried ensure", status: http.StatusBadGateway, call: ensure},
		{name: "retried upload", status: http.StatusBadGateway, call: upload},
		{name: "retried fetch", status: http.StatusBadGateway, call: fetch, removes: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			setEnv(t, map[string]string{"BULGE_RELEASE_ID": "1", "BULGE_ASSET": tarball})
			fake := serve(t)
			fake.failure = tt.status
			dir := filepath.Join(t.TempDir(), "out")
			put(t, filepath.Join(dir, tarball), "data")
			// The library would print the reply to the stderr of the time of its creation.
			stderr, err := os.Create(filepath.Join(t.TempDir(), "stderr"))
			if err != nil {
				t.Fatal(err)
			}
			original := os.Stderr
			t.Cleanup(func() { os.Stderr = original })
			os.Stderr = stderr
			var log strings.Builder
			err = tt.call(t.Context(), publisher(t, &log), dir)
			if err == nil || !strings.Contains(err.Error(), "o/n") ||
				!strings.Contains(err.Error(), "***") {
				t.Fatalf("error = %v", err)
			}
			printed, readErr := os.ReadFile(stderr.Name())
			if readErr != nil {
				t.Fatal(readErr)
			}
			if len(printed) != 0 {
				t.Errorf("stderr = %q", printed)
			}
			for _, text := range []string{err.Error(), log.String()} {
				if strings.Contains(text, token) {
					t.Errorf("the token is printed: %s", text)
				}
			}
			if _, err := os.Stat(dir); tt.removes && !os.IsNotExist(err) {
				t.Errorf("the directory stays: %v", err)
			}
		})
	}
}

func TestPublisher_Ensure_dryRun(t *testing.T) {
	for name, value := range map[string]string{"no token": "", "a token": token} {
		t.Run(name, func(t *testing.T) {
			setEnv(t, map[string]string{"BULGE_DRY_RUN": "1", "GH_TOKEN": value})
			fake := serve(t)
			var log strings.Builder
			id, err := publisher(t, &log).Ensure(t.Context(),
				Target{Tag: "v999", Draft: true, Name: "n", Body: "b"})
			if err != nil || id != 0 {
				t.Fatalf("Ensure() = %d, %v", id, err)
			}
			const want = "dry-run: ensure release repo=o/n tag=v999 draft=true " +
				`name="n" body="b"` + "\n"
			if log.String() != want {
				t.Errorf("log = %q, want %q", log.String(), want)
			}
			if n := fake.count(""); n != 0 {
				t.Errorf("requests = %d", n)
			}
		})
	}
}

func TestPublisher_Ensure_logError(t *testing.T) {
	setEnv(t, nil)
	fake := serve(t)
	failure := errors.New("no space left")
	_, err := publisher(t, failingWriter{failure}).Ensure(context.Background(),
		Target{Tag: "v999", Draft: true})
	if !errors.Is(err, failure) {
		t.Errorf("Ensure() error = %v, want %v", err, failure)
	}
	if n := fake.count(""); n != 0 {
		t.Errorf("requests = %d", n)
	}
}
