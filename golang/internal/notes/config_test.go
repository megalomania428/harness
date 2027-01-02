// Package notes configures pi in the container from the environment of the workflow.
package notes

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// clearEnv drops every variable of the host that the package or its container reads.
func clearEnv(t *testing.T) {
	t.Helper()
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		for _, prefix := range []string{"LLM_", "SEARCH_MCP_", "FETCH_MCP_", "NOTES_"} {
			if strings.HasPrefix(name, prefix) {
				unsetEnv(t, name)
			}
		}
	}
	for _, name := range []string{"GH_TOKEN", "GITHUB_ACTIONS", "GITHUB_REF_TYPE",
		"GITHUB_RUN_NUMBER", "GITHUB_RUN_ATTEMPT", "HTTP_PROXY", "http_proxy", "HTTPS_PROXY",
		"https_proxy", "SOCKS_PROXY", "socks_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY",
		"no_proxy"} {
		unsetEnv(t, name)
	}
}

func setEnv(t *testing.T, env map[string]string) {
	t.Helper()
	for name, value := range env {
		t.Setenv(name, value)
	}
}

func Test_timeout(t *testing.T) {
	tests := []struct {
		name, value string
		want        time.Duration
		warning     bool
	}{
		{name: "unset", want: 25 * time.Minute},
		{name: "set", value: "7", want: 7 * time.Minute},
		{name: "zero", value: "0", want: 25 * time.Minute, warning: true},
		{name: "negative", value: "-1", want: 25 * time.Minute, warning: true},
		{name: "not a number", value: "x", want: 25 * time.Minute, warning: true},
		{name: "duration overflow", value: "200000000", want: 25 * time.Minute,
			warning: true},
		{name: "integer overflow", value: "99999999999999999999", want: 25 * time.Minute,
			warning: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			clearEnv(t)
			if tt.value != "" {
				t.Setenv("NOTES_TIMEOUT", tt.value)
			}
			stderr := captureStderr(t)
			got := timeout()
			printed := stderr()
			if got != tt.want {
				t.Errorf("timeout() = %v, want %v", got, tt.want)
			}
			if warned := strings.Contains(printed, "warning: NOTES_TIMEOUT"); warned !=
				tt.warning {
				t.Errorf("stderr = %q, want a warning %v", printed, tt.warning)
			}
		})
	}
}

func Test_extensions(t *testing.T) {
	root := t.TempDir()
	full := filepath.Join(root, "ext")
	partial := filepath.Join(root, "partial")
	for _, file := range []string{filepath.Join(full, "log.ts"),
		filepath.Join(full, "retry.ts"), filepath.Join(partial, "log.ts")} {
		if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	tests := []struct {
		name, value, want string
		wantErr           bool
	}{
		{name: "unset"},
		{name: "absolute", value: full, want: full},
		{name: "relative to the root", value: "ext", want: full},
		{name: "no retry.ts", value: partial, wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			clearEnv(t)
			t.Setenv("NOTES_EXTENSIONS", tt.value)
			got, err := extensions(root)
			if (err != nil) != tt.wantErr {
				t.Fatalf("extensions() error = %v, wantErr %v", err, tt.wantErr)
			}
			if got != tt.want {
				t.Errorf("extensions() = %q, want %q", got, tt.want)
			}
		})
	}
}

// readJSON reads a written file of pi and checks that only the owner may read it.
func readJSON(t *testing.T, file string) map[string]any {
	t.Helper()
	info, err := os.Stat(file)
	if err != nil {
		t.Fatal(err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Errorf("mode of %s = %o, want 600", file, mode)
	}
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var value map[string]any
	if err := json.Unmarshal(data, &value); err != nil {
		t.Fatal(err)
	}
	return value
}

func parseJSON(t *testing.T, text string) map[string]any {
	t.Helper()
	var value map[string]any
	if err := json.Unmarshal([]byte(text), &value); err != nil {
		t.Fatal(err)
	}
	return value
}

func Test_writeConfig(t *testing.T) {
	const levels = `"thinkingLevelMap":{"low":"low","medium":"medium","high":"high",` +
		`"xhigh":"xhigh","max":"max"}`
	const settings = `"packages":["npm:pi-mcp-adapter"],"quietStartup":true,` +
		`"enableAnalytics":false,"collapseChangelog":true,"enableInstallTelemetry":false,` +
		`"lastChangelogVersion":"0.85.1","defaultProvider":"omni","theme":"dark"`
	const retry = `"retry":{"enabled":false,"provider":{"maxRetries":0}}`
	defaults := `{` + settings + `,"defaultModel":"","defaultThinkingLevel":"max"}`
	extended := func(retries string) string {
		return strings.TrimSuffix(defaults, "}") + `,` + retry + `,"llmRetries":` +
			retries + `}`
	}
	const noServers = `{"mcpServers":{}}`
	defaultModels := `{"providers":{"omni":{"baseUrl":"","api":"openai-responses",` +
		`"apiKey":"","compat":{"supportsReasoningEffort":true},"models":[{"id":"",` +
		`"reasoning":true,"contextWindow":1000000,"maxTokens":131072,` + levels + `}]}}}`
	tests := []struct {
		name     string
		env      map[string]string
		extended bool
		settings string
		models   string
		mcp      string
		wantErr  bool
	}{
		{name: "defaults", settings: defaults, models: defaultModels, mcp: noServers},
		{name: "set values", env: map[string]string{"LLM_URL": "http://llm", "LLM_NAME": "m",
			"LLM_KEY": "k", "LLM_LVL": "low", "LLM_EFF": "false", "LLM_RSN": "false",
			"LLM_CTX": "10", "LLM_MAX": "5", "LLM_API": "openai-completions",
			"SEARCH_MCP_URL": "http://search", "SEARCH_MCP_KEY": "s",
			"FETCH_MCP_URL": "http://fetch", "FETCH_MCP_KEY": "f"},
			settings: `{` + settings + `,"defaultModel":"m","defaultThinkingLevel":"low"}`,
			models: `{"providers":{"omni":{"baseUrl":"http://llm",` +
				`"api":"openai-completions","apiKey":"k",` +
				`"compat":{"supportsReasoningEffort":false},"models":[{"id":"m",` +
				`"reasoning":false,"contextWindow":10,"maxTokens":5,` + levels + `}]}}}`,
			mcp: `{"mcpServers":{"snomcy":{"url":"http://search","directTools":false,` +
				`"headers":{"Authorization":"Bearer s"}},"wripy":{"url":"http://fetch",` +
				`"directTools":false,"headers":{"Authorization":"Bearer f"}}}}`},
		{name: "server without a key or a URL", env: map[string]string{
			"SEARCH_MCP_URL": "http://search", "FETCH_MCP_KEY": "f"},
			settings: defaults, models: defaultModels, mcp: noServers},
		{name: "default retries", extended: true, settings: extended("111"),
			models: defaultModels, mcp: noServers},
		{name: "no retries", extended: true, env: map[string]string{"LLM_RETRIES": "0"},
			settings: extended("0"), models: defaultModels, mcp: noServers},
		{name: "set retries", extended: true, env: map[string]string{"LLM_RETRIES": "7"},
			settings: extended("7"), models: defaultModels, mcp: noServers},
		{name: "negative retries without extensions",
			env:      map[string]string{"LLM_RETRIES": "-1"},
			settings: defaults, models: defaultModels, mcp: noServers},
		{name: "negative retries", extended: true,
			env: map[string]string{"LLM_RETRIES": "-1"}, wantErr: true},
		{name: "wrong LLM_EFF", env: map[string]string{"LLM_EFF": "x"}, wantErr: true},
		{name: "wrong LLM_RSN", env: map[string]string{"LLM_RSN": "x"}, wantErr: true},
		{name: "wrong LLM_CTX", env: map[string]string{"LLM_CTX": "x"}, wantErr: true},
		{name: "zero LLM_CTX", env: map[string]string{"LLM_CTX": "0"}, wantErr: true},
		{name: "wrong LLM_MAX", env: map[string]string{"LLM_MAX": "x"}, wantErr: true},
		{name: "negative LLM_MAX", env: map[string]string{"LLM_MAX": "-1"}, wantErr: true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			clearEnv(t)
			setEnv(t, tt.env)
			dir := t.TempDir()
			err := writeConfig(dir, tt.extended)
			if (err != nil) != tt.wantErr {
				t.Fatalf("writeConfig() error = %v, wantErr %v", err, tt.wantErr)
			}
			if tt.wantErr {
				return
			}
			for name, want := range map[string]string{"settings.json": tt.settings,
				"models.json": tt.models, "mcp.json": tt.mcp} {
				got := readJSON(t, filepath.Join(dir, name))
				if !reflect.DeepEqual(got, parseJSON(t, want)) {
					t.Errorf("%s = %v, want %s", name, got, want)
				}
			}
		})
	}
}
