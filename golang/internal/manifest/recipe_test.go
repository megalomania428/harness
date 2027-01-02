package manifest

import (
	"reflect"
	"strings"
	"testing"
)

const validRecipe = "" +
	"image: img\n" +
	"shared: []\n" +
	"deps:\n" +
	"  - {name: pi, repo: o/r, tag: pi-v1.0, asset: pi-1_0.tgz}\n" +
	"tests:\n" +
	"  pre:\n" +
	"    steps: [a]\n" +
	"    jobs:\n" +
	"      - name: integration\n" +
	"        steps: [b]\n" +
	"  post:\n" +
	"    host: true\n" +
	"    timeout: 20\n" +
	"    steps: [c]\n" +
	"    jobs:\n" +
	"      - name: own\n" +
	"        image: other\n" +
	"        steps: [d]\n" +
	"      - name: plain\n" +
	"        host: false\n" +
	"        runner: big\n" +
	"        steps: [e]\n"

func Test_parseRecipe(t *testing.T) {
	type args struct {
		data []byte
		p    *Package
	}
	job := func(target, runner, image string, timeout int, host bool, step string) Job {
		return Job{Target: target, Runner: runner, Image: image, Timeout: timeout,
			Host: host, Steps: []string{step}}
	}
	const std = "ubuntu-24.04"
	want := &Package{
		Image:  "img",
		Shared: []string{},
		Deps: []Dependency{{Name: "pi", Repo: "o/r", Tag: "pi-v1.0",
			Asset: "pi-1_0.tgz"}},
		Pre: []Job{
			job("pre", std, "img", 22, false, "a"),
			job("pre-integration", std, "img", 22, false, "b"),
		},
		Post: []Job{
			job("post", std, "img", 20, true, "c"),
			job("post-own", std, "other", 20, false, "d"),
			job("post-plain", "big", "img", 20, false, "e"),
		},
	}
	pre := func(extra string) string {
		return "image: i\ntests:\n  pre:\n    " + extra + "\n"
	}
	dep := "{name: a, repo: o/r, tag: a-v1, asset: a-1.tgz}"
	bad := func(name, data, field string) struct {
		name    string
		args    args
		wantErr bool
		field   string
		want    *Package
	} {
		return struct {
			name    string
			args    args
			wantErr bool
			field   string
			want    *Package
		}{name, args{[]byte(data), &Package{}}, true, field, nil}
	}
	// Every string position of the schema, including the ones the sample omits.
	allStrings := "image: i\nshared: [common/**]\ntests:\n  pre:\n" +
		"    runner: r\n    image: x\n    steps: [a]\n"
	section := job("pre", "r", "x", 22, false, "a")
	tests := []struct {
		name    string
		args    args
		wantErr bool
		field   string
		want    *Package
	}{
		{name: "section strings", args: args{[]byte(allStrings), &Package{}},
			want: &Package{Image: "i", Shared: []string{"common/**"}, Pre: []Job{section}}},
		{name: "valid", args: args{[]byte(validRecipe), &Package{}}, want: want},
		bad("unknown", "image: i\nfoo: 1\n", "$.foo: unknown field"),
		bad("repeat", "image: i\nimage: j\n", "$.image: repeated key"),
		bad("null", "image:\n", "$.image"),
		bad("string type", "image: 1\n", "$.image: expected nonempty string"),
		bad("alias", "image: &a i\nshared: [*a]\n", "$.shared[0]: aliases"),
		bad("second document", "image: i\n---\nimage: j\n", "one YAML document"),
		bad("timeout type", pre("timeout: '5'\n    steps: [a]"), "$.tests.pre.timeout"),
		bad("timeout zero", pre("timeout: 0\n    steps: [a]"), "tests.pre.timeout"),
		bad("timeout 361", pre("timeout: 361\n    steps: [a]"), "tests.pre.timeout"),
		bad("empty steps", pre("steps: []"), "tests.pre.steps"),
		bad("host and image", pre("host: true\n    image: x\n    steps: [a]"),
			"tests.pre.image"),
		bad("repeated dep", "image: i\ndeps: ["+dep+", "+dep+"]\n", "deps[1].name"),
		bad("asset with directory", "image: i\ndeps: "+
			"[{name: a, repo: o/r, tag: a-v1, asset: d/a-1.tgz}]\n", "deps[0].asset"),
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := parseRecipe(tt.args.data, tt.args.p)
			if (err != nil) != tt.wantErr {
				t.Fatalf("parseRecipe() error = %v, wantErr %v", err, tt.wantErr)
			}
			if tt.wantErr && !strings.Contains(err.Error(), tt.field) {
				t.Errorf("parseRecipe() error = %v, want field %s", err, tt.field)
			}
			if tt.want != nil && !reflect.DeepEqual(tt.args.p, tt.want) {
				t.Errorf("parseRecipe() = %+v, want %+v", tt.args.p, tt.want)
			}
		})
	}
}
