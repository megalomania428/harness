package selector

// cspell:ignore pkgs

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"

	"github.com/megalomania428/harness/golang/internal/manifest"
)

func clearEnv(t *testing.T) {
	t.Helper()
	for _, key := range []string{"GITHUB_EVENT_NAME", "GITHUB_REF_TYPE", "GITHUB_REF_NAME",
		"BULGE_PACKAGES", "GITHUB_ACTIONS", "GH_TOKEN"} {
		t.Setenv(key, "")
	}
}

// blockNetwork fails every request of the clients cloned from the default transport.
func blockNetwork(t *testing.T) {
	t.Helper()
	previous := http.DefaultTransport
	blocked, ok := previous.(*http.Transport)
	if !ok {
		t.Fatalf("unexpected default transport %T", previous)
	}
	blocked = blocked.Clone()
	blocked.Proxy = func(*http.Request) (*url.URL, error) {
		return nil, errors.New("network is disabled in this test")
	}
	http.DefaultTransport = blocked
	t.Cleanup(func() { http.DefaultTransport = previous })
}

func TestMakeMatrix(t *testing.T) {
	blockNetwork(t)
	type args struct {
		ctx  context.Context
		root string
		pkgs []manifest.Package
	}
	alpha := manifest.Package{Name: "alpha", Version: "1.2.3",
		Pre:  []manifest.Job{{Target: "pre", Runner: "r", Timeout: 22}},
		Deps: []manifest.Dependency{{Name: "d", Repo: "o/r", Tag: "d-v1", Asset: "d-1.tgz"}},
	}
	beta := manifest.Package{Name: "beta", Version: "1.2.3",
		Post: []manifest.Job{{Target: "post", Runner: "r", Timeout: 5}},
	}
	both := args{context.Background(), "", []manifest.Package{alpha, beta}}
	onlyBeta := args{context.Background(), "", []manifest.Package{beta}}
	ambiguousAsset := alpha
	ambiguousAsset.Deps = []manifest.Dependency{
		{Name: "d", Repo: "o/r", Tag: "d-v1", Asset: "d-2_0-cli-1_0.tgz"}}
	ambiguousTag := alpha
	ambiguousTag.Deps = []manifest.Dependency{
		{Name: "d", Repo: "o/r", Tag: "d-v1.0-rev2.1", Asset: "d-1.tgz"}}
	ambiguous := func(p manifest.Package) args {
		return args{context.Background(), "", []manifest.Package{p}}
	}
	const (
		pins = `"deps":[{"name":"d","tag":"d-v1","asset":"d-1.tgz"}]`
		a    = `{"package":"alpha","has_pre":true,"pre":{"include":[{"target":"pre",` +
			`"runner":"r","timeout":22}]},"has_post":false,"post":null,` + pins + `}`
		b = `{"package":"beta","has_pre":false,"pre":null,"has_post":true,"post":` +
			`{"include":[{"target":"post","runner":"r","timeout":5}]},"deps":[]}`
		released = `{"package":"alpha","has_pre":false,"pre":null,"has_post":false,` +
			`"post":null,` + pins + `}`
	)
	matrix := func(entries ...string) string {
		return `{"include":[` + strings.Join(entries, ",") + `]}`
	}
	tag := func(name string) map[string]string {
		return map[string]string{"GITHUB_EVENT_NAME": "push", "GITHUB_REF_TYPE": "tag",
			"GITHUB_REF_NAME": name}
	}
	event := func(name, list string) map[string]string {
		return map[string]string{"GITHUB_EVENT_NAME": name, "BULGE_PACKAGES": list}
	}
	forced := tag("alpha-v1.2.3")
	forced["BULGE_PACKAGES"] = "alpha"
	type testCase struct {
		name     string
		env      map[string]string
		args     args
		want     string
		mode     string
		tag      string
		wantErr  bool
		errorHas string
	}
	tests := []testCase{
		{name: "local pins", args: both, want: matrix(a, b), mode: "draft"},
		{name: "local list", env: event("", "beta"), args: both, want: matrix(b),
			mode: "draft"},
		{name: "empty", args: args{ctx: context.Background()}, want: matrix(),
			mode: "draft"},
		{name: "schedule without deps", env: event("schedule", ""), args: onlyBeta,
			want: matrix(b), mode: "draft"},
		{name: "dispatch", env: event("workflow_dispatch", "beta"), args: both,
			want: matrix(b), mode: "draft"},
		{name: "unknown name", env: event("workflow_dispatch", "gamma"), args: both,
			wantErr: true, errorHas: `"gamma"`},
		{name: "branch push", env: map[string]string{"GITHUB_EVENT_NAME": "push",
			"GITHUB_REF_TYPE": "branch", "GITHUB_REF_NAME": "master"}, args: both,
			wantErr: true, errorHas: "requires a tag"},
		{name: "tag", env: tag("alpha-v1.2.3"), args: both, want: matrix(released),
			mode: "release", tag: "alpha-v1.2.3"},
		{name: "wrong tag", env: tag("alpha-v1.2.4"), args: both, wantErr: true,
			errorHas: "does not match"},
		{name: "list on push", env: forced, args: both, wantErr: true,
			errorHas: "not supported on push"},
		{name: "list on schedule", env: event("schedule", "alpha"), args: both,
			wantErr: true, errorHas: "not supported on schedule"},
		{name: "actions without token", env: map[string]string{
			"GITHUB_EVENT_NAME": "schedule", "GITHUB_ACTIONS": "true"}, args: both,
			wantErr: true, errorHas: "set GH_TOKEN"},
		{name: "ambiguous pinned asset", env: event("schedule", ""),
			args: ambiguous(ambiguousAsset), wantErr: true,
			errorHas: `alpha dependency d: pinned asset "d-2_0-cli-1_0.tgz": ambiguous`},
		{name: "ambiguous pinned tag", env: event("workflow_dispatch", ""),
			args: ambiguous(ambiguousTag), wantErr: true,
			errorHas: `alpha dependency d: pinned tag "d-v1.0-rev2.1": ambiguous`},
		{name: "ambiguous pins kept without fresh deps", args: ambiguous(ambiguousAsset),
			want: matrix(strings.Replace(a, "d-1.tgz", "d-2_0-cli-1_0.tgz", 1)),
			mode: "draft"},
	}
	// A list of separators holds no names but is still a forbidden value.
	for _, list := range []string{",", "  \t ", " ,\n, "} {
		push := tag("beta-v1.2.3")
		push["BULGE_PACKAGES"] = list
		for name, env := range map[string]map[string]string{"push": push,
			"pull_request": event("pull_request", list),
			"schedule":     event("schedule", list)} {
			tests = append(tests, testCase{name: name + " with " + strconv.Quote(list),
				env: env, args: onlyBeta, wantErr: true,
				errorHas: "BULGE_PACKAGES is not supported on " + name})
		}
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			clearEnv(t)
			for key, value := range tt.env {
				t.Setenv(key, value)
			}
			got, err := MakeMatrix(tt.args.ctx, tt.args.root, tt.args.pkgs)
			if (err != nil) != tt.wantErr {
				t.Fatalf("MakeMatrix() error = %v, wantErr %v", err, tt.wantErr)
			}
			if tt.wantErr {
				if !strings.Contains(err.Error(), tt.errorHas) {
					t.Errorf("MakeMatrix() error = %v, want %s", err, tt.errorHas)
				}
				return
			}
			data, err := json.Marshal(got.Packages)
			if err != nil {
				t.Fatal(err)
			}
			if string(data) != tt.want || got.Mode != tt.mode || got.Tag != tt.tag {
				t.Errorf("MakeMatrix() = %s %q %q, want %s %q %q",
					data, got.Mode, got.Tag, tt.want, tt.mode, tt.tag)
			}
		})
	}
}
