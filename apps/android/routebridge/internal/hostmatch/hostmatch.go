// Package hostmatch is the route engine's provider host grammar: exact
// lowercase DNS names plus a closed set of provider CDN patterns. Routes and
// the desktop dispatcher share it so both admit exactly the same hosts.
package hostmatch

import (
	"errors"
	"net"
	"regexp"
	"strings"
)

// Pattern matches one lowercase multi-label DNS name.
var Pattern = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$`)

var subdomainPatterns = map[string]bool{
	"*.ttvnw.net":     true,
	"*.twitchcdn.net": true,
	"*.abema-tv.com":  true,
}

// Twitch VOD storyboards (#683) live on per-VOD CloudFront distributions. This
// token admits exactly the app's accepted shape, one label of "d" plus 8-32
// lowercase alphanumerics, never other CloudFront, nested or lookalike hosts.
const twitchStoryboardHosts = "d*.cloudfront.net"

var twitchStoryboardHost = regexp.MustCompile(`^d[a-z0-9]{8,32}\.cloudfront\.net$`)

// ErrHosts reports an invalid host list.
var ErrHosts = errors.New("Invalid host list")

// Valid reports whether host is a lowercase DNS name, never an IP literal.
func Valid(host string) bool {
	return len(host) <= 253 && host == strings.ToLower(host) && Pattern.MatchString(host) && net.ParseIP(host) == nil
}

// Parse reads a comma-separated host list of at most 64 entries and 4096 bytes.
func Parse(input string) ([]string, error) {
	if len(input) > 4096 {
		return nil, ErrHosts
	}
	hosts := strings.Split(input, ",")
	if len(hosts) == 0 || len(hosts) > 64 {
		return nil, ErrHosts
	}
	for _, host := range hosts {
		if host != "*-abematv.akamaized.net" && host != twitchStoryboardHosts && !subdomainPatterns[host] && !Valid(host) {
			return nil, ErrHosts
		}
	}
	return hosts, nil
}

// Permits reports whether host matches one entry of a parsed list.
func Permits(allowed []string, host string) bool {
	if !Valid(host) {
		return false
	}
	for _, entry := range allowed {
		if host == entry {
			return true
		}
		if entry == "*-abematv.akamaized.net" && strings.HasSuffix(host, "-abematv.akamaized.net") {
			prefix := strings.TrimSuffix(host, "-abematv.akamaized.net")
			if prefix != "" && !strings.Contains(prefix, ".") {
				return true
			}
		}
		if entry == twitchStoryboardHosts && twitchStoryboardHost.MatchString(host) {
			return true
		}
		if subdomainPatterns[entry] && strings.HasSuffix(host, entry[1:]) {
			prefix := strings.TrimSuffix(host, entry[1:])
			if prefix != "" {
				return true
			}
		}
	}
	return false
}
