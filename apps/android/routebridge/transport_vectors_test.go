package routebridge

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"net.fstab.tachiai/routebridge/internal/routetransport"
)

// Every transport document in the model's vectors
// (conformance/model/route-*/reveal-route-transport.json) converts here: the
// model's values are the only route input the transports read.
func TestModelTransportVectorsConvert(t *testing.T) {
	convert := map[string]func(string) error{
		"wireguard":    func(document string) error { _, err := wireGuardValues(document); return err },
		"http-connect": func(document string) error { _, _, err := httpProxyValues(document); return err },
		"socks5":       func(document string) error { _, _, err := socks5Values(document); return err },
		"openconnect": func(document string) error {
			var values routetransport.OpenConnect
			return routetransport.Decode(document, &values)
		},
		"openvpn": func(document string) error {
			var values routetransport.OpenVPN
			return routetransport.Decode(document, &values)
		},
	}
	for kind, convert := range convert {
		raw, err := os.ReadFile(filepath.Join("..", "..", "..", "conformance", "model", "route-"+kind, "reveal-route-transport.json"))
		if err != nil {
			t.Fatal("No vectors: " + kind)
		}
		var file struct {
			Function string
			Cases    []struct {
				Name     string
				Expected struct{ Ok *string }
			}
		}
		if json.Unmarshal(raw, &file) != nil || file.Function != "reveal_route_transport" {
			t.Fatal("Bad vectors: " + kind)
		}
		converted := 0
		for _, item := range file.Cases {
			if item.Expected.Ok == nil {
				continue
			}
			converted++
			if convert(*item.Expected.Ok) != nil {
				t.Fatal("Model transport values refused: " + kind + ": " + item.Name)
			}
		}
		if converted == 0 {
			t.Fatal("No accepted vectors: " + kind)
		}
	}
}

// The local proxy credential rule is the core's route_credential_valid
// (conformance/routes/credential-valid.json).
func TestLocalCredentialPatternIsTheCoresRule(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "conformance", "routes", "credential-valid.json"))
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Function string
		Cases    []struct {
			Name     string
			Input    struct{ Value string }
			Expected bool
		}
	}
	if json.Unmarshal(raw, &file) != nil || file.Function != "route_credential_valid" || len(file.Cases) == 0 {
		t.Fatal("Bad vectors")
	}
	for _, item := range file.Cases {
		if localCredentialPattern.MatchString(item.Input.Value) != item.Expected {
			t.Errorf("%s: core %v", item.Name, item.Expected)
		}
	}
}
