// Package notes configures pi in the container from the environment of the workflow.
package notes

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"time"

	ci "github.com/megalomania428/go-lib-ci"
)

const (
	defaultMinutes = 25
	// maxSafeInteger is Number.MAX_SAFE_INTEGER, the largest llmRetries of retry.ts.
	maxSafeInteger = 1<<53 - 1
)

// timeUnit is the unit of NOTES_TIMEOUT. Tests shorten it.
var timeUnit = time.Minute

// extensionNames are in load order: log.ts prints the notices of retry.ts.
var extensionNames = []string{"log.ts", "retry.ts"}

func timeout() time.Duration {
	minutes, err := ci.ParseIntEnv("NOTES_TIMEOUT", defaultMinutes)
	if err != nil || minutes <= 0 || int64(minutes) > math.MaxInt64/int64(timeUnit) {
		fmt.Fprintf(os.Stderr, "warning: NOTES_TIMEOUT %q is not a number of minutes, "+
			"using %d\n", os.Getenv("NOTES_TIMEOUT"), defaultMinutes)
		minutes = defaultMinutes
	}
	return time.Duration(minutes) * timeUnit
}

// extensions returns the directory with log.ts and retry.ts of review-pi_dev, empty
// without NOTES_EXTENSIONS. A relative path starts at the root of the repository.
func extensions(root string) (string, error) {
	dir := os.Getenv("NOTES_EXTENSIONS")
	if dir == "" {
		return "", nil
	}
	if !filepath.IsAbs(dir) {
		dir = filepath.Join(root, dir)
	}
	for _, name := range extensionNames {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			return "", fmt.Errorf("NOTES_EXTENSIONS: %w", err)
		}
		if !info.Mode().IsRegular() {
			return "", fmt.Errorf("NOTES_EXTENSIONS: %s is not a regular file", name)
		}
	}
	return dir, nil
}

// writeConfig writes settings.json, models.json and mcp.json of pi.
func writeConfig(dir string, extended bool) error {
	settings, err := settingsConfig(extended)
	if err != nil {
		return err
	}
	models, err := modelsConfig()
	if err != nil {
		return err
	}
	for name, value := range map[string]any{"settings.json": settings,
		"models.json": models, "mcp.json": mcpConfig()} {
		data, err := json.Marshal(value)
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(dir, name), data, 0o600); err != nil {
			return err
		}
	}
	return nil
}

func settingsConfig(extended bool) (map[string]any, error) {
	settings := map[string]any{
		"packages": []string{"npm:pi-mcp-adapter"}, "quietStartup": true,
		"enableAnalytics": false, "collapseChangelog": true, "enableInstallTelemetry": false,
		"lastChangelogVersion": "0.85.1", "defaultProvider": "omni",
		"defaultModel":         os.Getenv("LLM_NAME"),
		"defaultThinkingLevel": ci.EnvDefault("LLM_LVL", "max"), "theme": "dark",
	}
	if !extended {
		return settings, nil
	}
	retries, err := ci.ParseIntEnv("LLM_RETRIES", 111)
	if err != nil {
		return nil, err
	}
	if retries < 0 || int64(retries) > maxSafeInteger {
		return nil, fmt.Errorf("LLM_RETRIES %d: expected 0 to %d", retries,
			int64(maxSafeInteger))
	}
	// retry.ts replaces the retries of pi and refuses to load while they are enabled.
	settings["retry"] = map[string]any{"enabled": false,
		"provider": map[string]int{"maxRetries": 0}}
	settings["llmRetries"] = retries
	return settings, nil
}

func modelsConfig() (map[string]any, error) {
	effort, err := strconv.ParseBool(ci.EnvDefault("LLM_EFF", "true"))
	if err != nil {
		return nil, fmt.Errorf("LLM_EFF: %w", err)
	}
	reasoning, err := strconv.ParseBool(ci.EnvDefault("LLM_RSN", "true"))
	if err != nil {
		return nil, fmt.Errorf("LLM_RSN: %w", err)
	}
	window, err := ci.ParseIntEnv("LLM_CTX", 1000000)
	if err != nil {
		return nil, err
	}
	tokens, err := ci.ParseIntEnv("LLM_MAX", 131072)
	if err != nil {
		return nil, err
	}
	if window <= 0 || tokens <= 0 {
		return nil, fmt.Errorf("LLM_CTX %d and LLM_MAX %d must be positive", window, tokens)
	}
	levels := map[string]string{}
	for _, level := range []string{"low", "medium", "high", "xhigh", "max"} {
		levels[level] = level
	}
	model := map[string]any{"id": os.Getenv("LLM_NAME"), "reasoning": reasoning,
		"contextWindow": window, "maxTokens": tokens, "thinkingLevelMap": levels}
	provider := map[string]any{"baseUrl": os.Getenv("LLM_URL"),
		"api": ci.EnvDefault("LLM_API", "openai-responses"), "apiKey": os.Getenv("LLM_KEY"),
		"compat": map[string]bool{"supportsReasoningEffort": effort},
		"models": []any{model}}
	return map[string]any{"providers": map[string]any{"omni": provider}}, nil
}

// mcpConfig leaves out a server without its URL or key.
func mcpConfig() map[string]any {
	servers := map[string]any{}
	prefixes := map[string]string{"wripy": "FETCH_MCP", "snomcy": "SEARCH_MCP"}
	for name, prefix := range prefixes {
		url, key := os.Getenv(prefix+"_URL"), os.Getenv(prefix+"_KEY")
		if url != "" && key != "" {
			servers[name] = map[string]any{"url": url, "directTools": false,
				"headers": map[string]string{"Authorization": "Bearer " + key}}
		}
	}
	return map[string]any{"mcpServers": servers}
}
