package selector

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	ci "github.com/megalomania428/go-lib-ci"
	"github.com/megalomania428/harness/golang/internal/manifest"
)

func release(tag string, assets ...string) ci.Release {
	item := ci.Release{TagName: tag}
	for _, name := range assets {
		item.Assets = append(item.Assets, ci.Asset{Name: name})
	}
	return item
}

// releaseServer serves one page per slice and links them with relative URLs.
func releaseServer(
	t *testing.T, pages [][]ci.Release, next string,
) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	hits := &atomic.Int32{}
	server := httptest.NewServer(http.HandlerFunc(func(
		w http.ResponseWriter, r *http.Request,
	) {
		hits.Add(1)
		if r.Method != http.MethodGet || r.URL.Path != "/repos/o/r/releases" ||
			r.Header.Get("Authorization") != "Bearer token" ||
			r.Header.Get("Accept") != "application/vnd.github+json" {
			t.Errorf("unexpected request %s %s %v", r.Method, r.URL, r.Header)
		}
		page, _ := strconv.Atoi(r.URL.Query().Get("page"))
		link := next
		if link == "" && page+1 < len(pages) {
			link = "releases?page=" + strconv.Itoa(page+1)
		}
		if link != "" {
			w.Header().Set("Link", "<"+link+`>; rel="next"`)
		}
		if err := json.NewEncoder(w).Encode(pages[page]); err != nil {
			t.Error(err)
		}
	}))
	t.Cleanup(server.Close)
	return server, hits
}

// captureStderr redirects os.Stderr to a file and returns a reader of it.
func captureStderr(t *testing.T) func() string {
	t.Helper()
	file, err := os.Create(filepath.Join(t.TempDir(), "stderr"))
	if err != nil {
		t.Fatal(err)
	}
	previous := os.Stderr
	os.Stderr = file
	t.Cleanup(func() {
		os.Stderr = previous
		_ = file.Close()
	})
	return func() string {
		data, err := os.ReadFile(file.Name())
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
}

func Test_resolver_latest(t *testing.T) {
	type fields struct {
		pages [][]ci.Release
	}
	type args struct {
		ctx context.Context
		dep manifest.Dependency
	}
	dep := func(tag, asset string) args {
		return args{context.Background(),
			manifest.Dependency{Name: "d", Repo: "o/r", Tag: tag, Asset: asset}}
	}
	one := func(releases ...ci.Release) fields {
		return fields{[][]ci.Release{releases}}
	}
	draft, pre := release("tool-v9.0p1", "tool-9_0-p1.tgz"),
		release("tool-v8.0p1", "tool-8_0-p1.tgz")
	draft.Draft, pre.Prerelease = true, true
	ambiguousDraft, ambiguousPre := release("tool-v7.0-rev2.1"), release("tool-v8.0-rev2.1")
	ambiguousDraft.Draft, ambiguousPre.Prerelease = true, true
	pinned := dep("tool-v1.0p001", "tool-1_0-p001.tgz")
	low := release("tool-v1.02", "tool-1_02.tgz")
	high := release("tool-v1.2", "tool-1_2.tgz")
	tie := DepVersion{Name: "d", Tag: "tool-v1.2", Asset: "tool-1_2.tgz"}
	tests := []struct {
		name     string
		fields   fields
		args     args
		want     DepVersion
		wantErr  bool
		errorHas string
		hits     int32
		warning  string
		other    manifest.Dependency // A second dependency of the same repository.
		wantNext DepVersion
	}{
		{
			name: "numeric maximum over all pages",
			fields: fields{[][]ci.Release{
				{release("tool-v1.0p9", "tool-1_0-p9.tgz"), draft, pre,
					release("lib-v2.0p1", "lib-2_0-p1.tgz")},
				{release("tool-v1.0p010", "tool-1_0-p010.tgz", "notes.txt"),
					release("lib-v2.0p002", "lib-2_0-p002.tgz")},
			}},
			args: pinned,
			want: DepVersion{Name: "d", Tag: "tool-v1.0p010", Asset: "tool-1_0-p010.tgz"},
			hits: 2,
			other: manifest.Dependency{Name: "e", Repo: "o/r", Tag: "lib-v1.0p001",
				Asset: "lib-1_0-p001.tgz"},
			wantNext: DepVersion{Name: "e", Tag: "lib-v2.0p002", Asset: "lib-2_0-p002.tgz"},
		},
		{name: "tie", fields: one(low, high), args: pinned, want: tie, hits: 1},
		{name: "tie reversed", fields: one(high, low), args: pinned, want: tie, hits: 1},
		{name: "no matching release", fields: one(release("other-v1.0", "tool-1_0.tgz")),
			args: pinned, wantErr: true, errorHas: "no published release", hits: 1},
		{name: "no asset", fields: one(release("tool-v1.1", "other-1_1.tgz")),
			args: pinned, wantErr: true, errorHas: "got 0", hits: 1},
		{name: "two assets",
			fields: one(release("tool-v1.1", "tool-1_1.tgz", "tool-1_2.tgz")),
			args:   pinned, wantErr: true, errorHas: "got 2", hits: 1},
		{name: "asset without boundary", fields: one(), args: dep("tool-v1.0", "tool.tgz"),
			wantErr: true, errorHas: "missing version boundary"},
		{
			name: "digits in family names",
			fields: one(release("tool-v2-v1.0", "tool-2-cli-9_0.tgz"),
				release("tool-v1.2.4", "tool-2-cli-1_1.tgz", "tool-3-other.tgz")),
			args: dep("tool-v1.2.3-rev2", "tool-2-cli-1_0.tgz"),
			want: DepVersion{Name: "d", Tag: "tool-v1.2.4", Asset: "tool-2-cli-1_1.tgz"},
			hits: 1,
		},
		{
			name:   "foreign asset family",
			fields: one(release("tool-v1.1", "tool-1_1.tgz", "tool-2-cli-1_0.tgz")),
			args:   dep("tool-v1.0", "tool-1_0.tgz"),
			want:   DepVersion{Name: "d", Tag: "tool-v1.1", Asset: "tool-1_1.tgz"},
			hits:   1,
		},
		{
			name:   "v number inside the rev suffix",
			fields: one(release("tool-v6-rev2", "tool-6.tgz")),
			args:   dep("tool-v5-rev2", "tool-5.tgz"),
			want:   DepVersion{Name: "d", Tag: "tool-v6-rev2", Asset: "tool-6.tgz"},
			hits:   1,
		},
		{
			name: "ambiguous candidate tags",
			fields: one(release("tool-v6.0-rev2.1"), release("tool-v5.1", "tool-5_1.tgz"),
				release("other-v1.0-rev2.1"), release("tool-version-v1.0-v2.0"), ambiguousDraft,
				ambiguousPre),
			args:    dep("tool-v5.0", "tool-5_0.tgz"),
			want:    DepVersion{Name: "d", Tag: "tool-v5.1", Asset: "tool-5_1.tgz"},
			hits:    1,
			warning: `warning: skip release "tool-v6.0-rev2.1": ambiguous version boundary` + "\n",
		},
		{name: "only an ambiguous candidate tag", fields: one(release("tool-v6-v2")),
			args: dep("tool-v5", "tool-5.tgz"), wantErr: true,
			errorHas: "no published release", hits: 1,
			warning: `warning: skip release "tool-v6-v2": ambiguous version boundary` + "\n"},
		{name: "ambiguous pinned asset", fields: one(release("tool-v1.1",
			"tool-3_0-other-1_1.tgz")), args: dep("tool-v1.0", "tool-2_0-cli-1_0.tgz"),
			wantErr: true, errorHas: `pinned asset "tool-2_0-cli-1_0.tgz": ambiguous`},
		{name: "ambiguous pinned asset of single numbers", fields: one(),
			args: dep("tool-v1.0", "tool-2-cli-1.tgz"), wantErr: true,
			errorHas: `pinned asset "tool-2-cli-1.tgz": ambiguous`},
		{name: "ambiguous first tag stage", fields: one(),
			args: dep("tool-v1.0-rev2.1", "tool-1_0.tgz"), wantErr: true,
			errorHas: `pinned tag "tool-v1.0-rev2.1": ambiguous`},
		{name: "ambiguous second tag stage", fields: one(),
			args: dep("tool-v1-v2", "tool-1.tgz"), wantErr: true,
			errorHas: `pinned tag "tool-v1-v2": ambiguous`},
		{name: "ambiguous last tag stage", fields: one(),
			args: dep("av1bv2", "tool-1.tgz"), wantErr: true,
			errorHas: `pinned tag "av1bv2": ambiguous`},
		{name: "tag without boundary", fields: one(), args: dep("tool", "tool-1.tgz"),
			wantErr: true, errorHas: `pinned tag "tool": missing`},
		{
			name:   "last tag stage",
			fields: one(release("tool_v6", "tool-6.tgz")),
			args:   dep("tool_v5", "tool-5.tgz"),
			want:   DepVersion{Name: "d", Tag: "tool_v6", Asset: "tool-6.tgz"},
			hits:   1,
		},
		{
			name: "ambiguous candidate asset",
			fields: one(release("tool-v1.1", "tool-1_1.tgz", "tool-2_0-cli-1_1.tgz",
				"tool-3_0-other-1_1.tgz")),
			args: dep("tool-v1.0", "tool-1_0.tgz"),
			want: DepVersion{Name: "d", Tag: "tool-v1.1", Asset: "tool-1_1.tgz"},
			hits: 1,
		},
		{name: "only an ambiguous candidate asset",
			fields: one(release("tool-v1.1", "tool-3_0-other-1_1.tgz")),
			args:   pinned, wantErr: true, errorHas: "got 0", hits: 1},
		{
			name: "real pi prefixes",
			fields: one(release("pi-v0.86.0p001", "pi-0_86_0-p001.tgz"),
				release("pi-web-v9.0p001", "pi-web-9_0-p001.tgz")),
			args: dep("pi-v0.85.1p004", "pi-0_85_1-p004.tgz"),
			want: DepVersion{Name: "d", Tag: "pi-v0.86.0p001", Asset: "pi-0_86_0-p001.tgz"},
			hits: 1,
		},
		{
			name: "real subagents prefixes",
			fields: one(release("pi-subagents-v0.70.0p001",
				"pi-subagents-0_70_0-p001.tgz")),
			args: dep("pi-subagents-v0.69.0p011", "pi-subagents-0_69_0-p011.tgz"),
			want: DepVersion{Name: "d", Tag: "pi-subagents-v0.70.0p001",
				Asset: "pi-subagents-0_70_0-p001.tgz"},
			hits: 1,
		},
		{
			name: "real web prefixes",
			fields: one(release("pi-web-v1.202610.0p001",
				"pi-web-1_202610_0-p001.tgz")),
			args: dep("pi-web-v1.202609.0p025", "pi-web-1_202609_0-p025.tgz"),
			want: DepVersion{Name: "d", Tag: "pi-web-v1.202610.0p001",
				Asset: "pi-web-1_202610_0-p001.tgz"},
			hits: 1,
		},
		{
			name:   "single numeric component",
			fields: one(release("tool-v6", "tool-6.tgz")),
			args:   dep("tool-v5", "tool-5.tgz"),
			want:   DepVersion{Name: "d", Tag: "tool-v6", Asset: "tool-6.tgz"},
			hits:   1,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			server, hits := releaseServer(t, tt.fields.pages, "")
			r := &resolver{client: server.Client(), base: server.URL, token: "token",
				cache: make(map[string][]ci.Release)}
			stderr := captureStderr(t)
			// The second call stands for another dependency of the same repository.
			if tt.other.Name == "" {
				tt.other, tt.wantNext = tt.args.dep, tt.want
			}
			for i, dep := range []manifest.Dependency{tt.args.dep, tt.other} {
				got, err := r.latest(tt.args.ctx, dep)
				want := []DepVersion{tt.want, tt.wantNext}[i]
				if (err != nil) != tt.wantErr {
					t.Fatalf("resolver.latest() error = %v, wantErr %v", err, tt.wantErr)
				}
				if tt.wantErr && !strings.Contains(err.Error(), tt.errorHas) {
					t.Errorf("resolver.latest() error = %v, want %s", err, tt.errorHas)
				}
				if got != want {
					t.Errorf("resolver.latest() = %v, want %v", got, want)
				}
			}
			if got, want := stderr(), strings.Repeat(tt.warning, 2); got != want {
				t.Errorf("stderr = %q, want %q", got, want)
			}
			if hits.Load() != tt.hits {
				t.Errorf("GET count = %d, want %d", hits.Load(), tt.hits)
			}
		})
	}
	t.Run("foreign next page", func(t *testing.T) {
		foreign, foreignHits := releaseServer(t, [][]ci.Release{{}}, "")
		server, _ := releaseServer(t, [][]ci.Release{{}},
			foreign.URL+"/repos/o/r/releases?page=1")
		r := &resolver{client: server.Client(), base: server.URL, token: "token",
			cache: make(map[string][]ci.Release)}
		_, err := r.latest(context.Background(), pinned.dep)
		if err == nil || !strings.Contains(err.Error(), "invalid next page URL") {
			t.Errorf("resolver.latest() error = %v", err)
		}
		if foreignHits.Load() != 0 {
			t.Errorf("foreign server received %d requests", foreignHits.Load())
		}
	})
}
