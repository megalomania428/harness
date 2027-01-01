package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func Test_runTest(t *testing.T) {
	type args struct {
		ctx context.Context
	}
	tests := []struct {
		name    string
		args    args
		pkg     string
		wantErr bool
	}{
		{name: "known package", args: args{context.Background()}, pkg: "alpha"},
		{name: "unknown package", args: args{context.Background()}, pkg: "beta",
			wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			for _, kv := range os.Environ() {
				key, _, _ := strings.Cut(kv, "=")
				if strings.HasPrefix(key, "BULGE_") || strings.HasPrefix(key, "GITHUB_") ||
					key == "GH_TOKEN" {
					t.Setenv(key, "")
					if err := os.Unsetenv(key); err != nil {
						t.Fatal(err)
					}
				}
			}
			t.Setenv("TMPDIR", t.TempDir())
			t.Setenv("BULGE_CACHE_DIR", t.TempDir())
			t.Setenv("BULGE_PACKAGE", tt.pkg)
			t.Setenv("BULGE_TARGET", "pre")
			root := gitRepo(t, map[string]string{
				"alpha/package.json": `{"version":"1.2.3"}`,
				"alpha/build.yaml": "image: img\ntests:\n  pre:\n    host: true\n" +
					"    steps: [touch ran]\n",
			})
			err := runTest(tt.args.ctx, root)
			if (err != nil) != tt.wantErr {
				t.Errorf("runTest() error = %v, wantErr %v", err, tt.wantErr)
			}
			if _, err := os.Stat(filepath.Join(root, "alpha", "ran")); (err == nil) ==
				tt.wantErr {
				t.Errorf("step: %v", err)
			}
		})
	}
}
