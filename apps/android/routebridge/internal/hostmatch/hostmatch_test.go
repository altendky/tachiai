package hostmatch

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The shared core's route host vectors (conformance/routes): this matcher
// must give the core's answer for every case, and accept every host list
// the core hands Android and the desktop app.
func vectors(t *testing.T, name string, function string) []struct {
	Name     string
	Input    json.RawMessage
	Expected json.RawMessage
} {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "conformance", "routes", name))
	if err != nil {
		t.Fatal("No vectors: " + name)
	}
	var file struct {
		Function string
		Cases    []struct {
			Name     string
			Input    json.RawMessage
			Expected json.RawMessage
		}
	}
	if json.Unmarshal(raw, &file) != nil || file.Function != function || len(file.Cases) == 0 {
		t.Fatal("Bad vectors: " + name)
	}
	return file.Cases
}

func TestSharedHostMatchVectors(t *testing.T) {
	for _, item := range vectors(t, "host-match.json", "route_host_match") {
		var input struct {
			Hosts []string
			Host  string
		}
		var expected struct {
			Claimed   bool
			Permitted bool
		}
		if json.Unmarshal(item.Input, &input) != nil || json.Unmarshal(item.Expected, &expected) != nil {
			t.Fatal("Bad case: " + item.Name)
		}
		if Claims(input.Hosts, input.Host) != expected.Claimed || Permits(input.Hosts, input.Host) != expected.Permitted {
			t.Fatal("Unexpected classification: " + item.Name)
		}
	}
}

func TestSharedHostListVectors(t *testing.T) {
	for _, item := range vectors(t, "host-list-valid.json", "route_host_list_valid") {
		var input struct{ Hosts []string }
		var expected bool
		if json.Unmarshal(item.Input, &input) != nil || json.Unmarshal(item.Expected, &expected) != nil {
			t.Fatal("Bad case: " + item.Name)
		}
		if _, err := Parse(strings.Join(input.Hosts, ",")); (err == nil) != expected {
			t.Fatal("Unexpected list verdict: " + item.Name)
		}
	}
}

// Every list the core gives a route lease or the desktop dispatcher parses,
// and no host falls under both providers' lists.
func TestSharedHostTables(t *testing.T) {
	for _, name := range []string{"purpose-hosts.json", "provider-hosts.json"} {
		function := "route_" + strings.ReplaceAll(strings.TrimSuffix(name, ".json"), "-", "_")
		for _, item := range vectors(t, name, function) {
			var hosts []string
			if json.Unmarshal(item.Expected, &hosts) != nil {
				t.Fatal("Bad case: " + item.Name)
			}
			if _, err := Parse(strings.Join(hosts, ",")); err != nil {
				t.Fatal("List refused: " + item.Name)
			}
		}
	}
	providers := map[string][]string{}
	for _, item := range vectors(t, "provider-hosts.json", "route_provider_hosts") {
		var hosts []string
		json.Unmarshal(item.Expected, &hosts)
		providers[item.Name] = hosts
	}
	for _, item := range vectors(t, "host-match.json", "route_host_match") {
		var input struct{ Host string }
		json.Unmarshal(item.Input, &input)
		claimed := 0
		for _, hosts := range providers {
			if Claims(hosts, input.Host) {
				claimed++
			}
		}
		if claimed > 1 {
			t.Fatal("Host claimed twice: " + item.Name)
		}
	}
}

func TestParseRefusesMalformedLists(t *testing.T) {
	for _, input := range []string{"", "Abema.tv", "*.example.com", "1.2.3.4", "abema.tv,", strings.Repeat("a.b,", 65) + "a.b", "localhost"} {
		if _, err := Parse(input); err == nil {
			t.Fatal("Accepted: " + input)
		}
	}
	if hosts, err := Parse("abema.tv,*-abematv.akamaized.net,d*.cloudfront.net,*.ttvnw.net"); err != nil || len(hosts) != 4 {
		t.Fatal("Valid list refused")
	}
}

func TestPermitsRequiresTheGrammar(t *testing.T) {
	hosts, _ := Parse("*.ttvnw.net,abema.tv")
	for _, host := range []string{"a_b.ttvnw.net", "ABEMA.TV", "abema.tv.", ".ttvnw.net"} {
		if Permits(hosts, host) {
			t.Fatal("Permitted: " + host)
		}
		if host != ".ttvnw.net" && !Claims(hosts, host) {
			t.Fatal("Not claimed: " + host)
		}
	}
}
