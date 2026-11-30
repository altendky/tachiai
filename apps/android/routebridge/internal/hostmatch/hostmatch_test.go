package hostmatch

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

type fixture struct {
	Providers map[string][]string
	Cases     []struct {
		Host      string
		Provider  *string
		Permitted bool
	}
}

// The desktop app's tests read the same file and must agree.
func TestSharedProviderHostCases(t *testing.T) {
	raw, err := os.ReadFile("testdata/provider-hosts.json")
	if err != nil {
		t.Fatal("No fixture")
	}
	var value fixture
	if json.Unmarshal(raw, &value) != nil || len(value.Cases) == 0 {
		t.Fatal("Bad fixture")
	}
	lists := map[string][]string{}
	for provider, hosts := range value.Providers {
		parsed, err := Parse(strings.Join(hosts, ","))
		if err != nil {
			t.Fatal("Provider list refused: " + provider)
		}
		lists[provider] = parsed
	}
	for _, item := range value.Cases {
		claimed, permitted := "", false
		for provider, hosts := range lists {
			if Claims(hosts, item.Host) {
				if claimed != "" {
					t.Fatal("Host claimed twice: " + item.Host)
				}
				claimed = provider
				permitted = Permits(hosts, strings.TrimSuffix(strings.ToLower(item.Host), "."))
			}
		}
		want := ""
		if item.Provider != nil {
			want = *item.Provider
		}
		if claimed != want || permitted != item.Permitted {
			t.Fatal("Unexpected classification: " + item.Host)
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
