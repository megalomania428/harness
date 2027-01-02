// Package selector finds the latest GitHub releases of dependencies.
package selector

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"

	ci "github.com/megalomania428/go-lib-ci"
	"github.com/megalomania428/harness/golang/internal/manifest"
)

var rx = regexp.MustCompile
var tagStages = []*regexp.Regexp{rx(`v[0-9]+\.[0-9]`), rx(`-v[0-9]`), rx(`v[0-9]`)}
var assetStages = []*regexp.Regexp{rx(`-[0-9]+[._][0-9]`), rx(`-[0-9]`)}
var errAmbiguous = errors.New("ambiguous version boundary")
var digits = regexp.MustCompile(`[0-9]+`)
var nextLink = regexp.MustCompile(`<([^<>]+)>\s*;\s*rel="next"`)

type resolver struct {
	client      *http.Client
	base, token string
	cache       map[string][]ci.Release
}

func (r *resolver) latest(
	ctx context.Context, dep manifest.Dependency,
) (DepVersion, error) {
	tagPrefix, err := family(dep.Tag, tagStages)
	if err != nil {
		return DepVersion{}, fmt.Errorf("pinned tag %q: %w", dep.Tag, err)
	}
	assetPrefix, err := family(dep.Asset, assetStages)
	if err != nil {
		return DepVersion{}, fmt.Errorf("pinned asset %q: %w", dep.Asset, err)
	}
	releases, err := r.list(ctx, dep.Repo)
	if err != nil {
		return DepVersion{}, err
	}
	var best ci.Release
	for _, release := range releases {
		if release.Draft || release.Prerelease {
			continue
		}
		prefix, err := family(release.TagName, tagStages)
		rest, ok := strings.CutPrefix(release.TagName, tagPrefix)
		if errors.Is(err, errAmbiguous) && ok && strings.IndexAny(rest, "0123456789") == 0 {
			fmt.Fprintf(os.Stderr, "warning: skip release %q: %v\n", release.TagName, err)
		}
		if prefix == tagPrefix && compareTags(release.TagName, best.TagName) > 0 {
			best = release
		}
	}
	if best.TagName == "" {
		return DepVersion{}, fmt.Errorf("no published release in %s with prefix %q",
			dep.Repo, tagPrefix)
	}
	assetName, count := "", 0
	for _, item := range best.Assets {
		prefix, _ := family(item.Name, assetStages) // An ambiguous asset never matches.
		if strings.HasSuffix(item.Name, ".tgz") && prefix == assetPrefix {
			assetName, count = item.Name, count+1
		}
	}
	if count != 1 {
		return DepVersion{}, fmt.Errorf("%s %s: expected one %s tarball, got %d",
			dep.Repo, best.TagName, assetPrefix, count)
	}
	return DepVersion{Name: dep.Name, Tag: best.TagName, Asset: assetName}, nil
}

// family returns the literal prefix before the version of the first matching stage.
func family(name string, stages []*regexp.Regexp) (string, error) {
	for _, stage := range stages {
		hits := stage.FindAllStringIndex(name, 2)
		if len(hits) > 1 {
			return "", errAmbiguous
		}
		if len(hits) == 1 {
			start := hits[0][0]
			return name[:start+digits.FindStringIndex(name[start:])[0]], nil
		}
	}
	return "", errors.New("missing version boundary")
}

func compareTags(a, b string) int {
	x, y := digits.FindAllString(a, -1), digits.FindAllString(b, -1)
	return cmp.Or(slices.CompareFunc(x, y, func(a, b string) int {
		a, b = strings.TrimLeft(a, "0"), strings.TrimLeft(b, "0")
		return cmp.Or(len(a)-len(b), strings.Compare(a, b))
	}), strings.Compare(a, b))
}

func (r *resolver) list(ctx context.Context, repo string) ([]ci.Release, error) {
	key := strings.ToLower(repo)
	if releases, ok := r.cache[key]; ok {
		return releases, nil
	}
	seen := make(map[string]bool)
	var releases []ci.Release
	for page := r.base + "/repos/" + repo + "/releases?per_page=100"; page != ""; {
		if seen[page] {
			return nil, fmt.Errorf("pagination cycle for %s", repo)
		}
		seen[page] = true
		batch, next, err := r.get(ctx, page)
		if err != nil {
			return nil, fmt.Errorf("list releases for %s: %w", repo, err)
		}
		releases, page = append(releases, batch...), next
	}
	r.cache[key] = releases
	return releases, nil
}

func (r *resolver) get(ctx context.Context, page string) ([]ci.Release, string, error) {
	var batch []ci.Release
	var next string
	var permanent error
	err := ci.Retry(ctx, ci.RetryOptions{Name: "list releases",
		BackoffOptions: ci.BackoffOptions{MaxRetries: 2}}, func(ctx context.Context) error {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, page, nil)
		if err != nil {
			permanent = err
			return nil
		}
		req.Header.Set("Accept", "application/vnd.github+json")
		if r.token != "" {
			req.Header.Set("Authorization", "Bearer "+r.token)
		}
		res, err := r.client.Do(req)
		if err != nil {
			return err
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			err = fmt.Errorf("GitHub API: HTTP %s", res.Status)
			if res.StatusCode == http.StatusTooManyRequests || res.StatusCode >= 500 {
				return err
			}
			permanent = err
			return nil
		}
		batch = nil
		if err = json.NewDecoder(res.Body).Decode(&batch); err != nil {
			return fmt.Errorf("decode releases: %w", err)
		}
		next, permanent = following(req.URL, res.Request.URL, res.Header.Values("Link"))
		return nil
	})
	return batch, next, errors.Join(err, permanent)
}

func following(origin, current *url.URL, links []string) (string, error) {
	for _, link := range links {
		if hit := nextLink.FindStringSubmatch(link); hit != nil {
			next, err := current.Parse(hit[1])
			if err != nil || next.Host != origin.Host || next.Scheme != origin.Scheme ||
				next.User != nil || next.Fragment != "" {
				return "", errors.New("invalid next page URL from GitHub")
			}
			return next.String(), nil
		}
	}
	return "", nil
}
