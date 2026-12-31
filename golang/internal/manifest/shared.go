// Package manifest validates and matches the shared path patterns.
package manifest

import (
	"path"
	"strings"
)

func validGlob(pattern string) bool {
	if strings.ContainsAny(pattern, ":\\") || path.Clean(pattern) != pattern {
		return false
	}
	for segment := range strings.SplitSeq(pattern, "/") {
		if segment == "" || segment == "." || segment == ".." ||
			(segment != "**" && strings.Contains(segment, "**")) {
			return false
		}
		if _, err := path.Match(segment, ""); err != nil {
			return false
		}
	}
	return true
}

// MatchShared also works for paths removed by the diff.
func (p Package) MatchShared(file string) bool {
	parts := strings.Split(file, "/")
	for _, pattern := range p.Shared {
		if file == pattern || (!strings.ContainsAny(pattern, "*?[") &&
			strings.HasPrefix(file, pattern+"/")) || match(strings.Split(pattern, "/"), parts) {
			return true
		}
	}
	return false
}

func match(pattern, file []string) bool {
	if len(pattern) == 0 {
		return len(file) == 0
	}
	if pattern[0] == "**" {
		return match(pattern[1:], file) || (len(file) > 0 && match(pattern, file[1:]))
	}
	if len(file) == 0 {
		return false
	}
	ok, _ := path.Match(pattern[0], file[0])
	return ok && match(pattern[1:], file[1:])
}
