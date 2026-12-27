package transportlimits

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// The bridge's defaults are the core's route_transport_limits.
func TestDefaultIsTheCoresVector(t *testing.T) {
	raw, err := os.ReadFile("../../../../../conformance/routes/transport-limits.json")
	if err != nil {
		t.Fatal(err)
	}
	var vector struct {
		Cases []struct {
			Expected json.RawMessage `json:"expected"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &vector); err != nil || len(vector.Cases) != 1 {
		t.Fatal("unreadable vector")
	}
	limits, err := Decode(vector.Cases[0].Expected)
	if err != nil || limits != Default {
		t.Fatalf("core %+v, bridge %+v (%v)", limits, Default, err)
	}
}

func TestDecodeFailsClosed(t *testing.T) {
	good, _ := json.Marshal(Default)
	if limits, err := Decode(good); err != nil || limits != Default {
		t.Fatal("the defaults must decode")
	}
	for name, document := range map[string]string{
		"extra":    strings.Replace(string(good), `"stopMs":7000`, `"stopMs":7000,"extra":1`, 1),
		"missing":  strings.Replace(string(good), `,"stopMs":7000`, ``, 1),
		"unknown":  `{"inputMs":5000}`,
		"zero":     strings.Replace(string(good), `"dialMs":30000`, `"dialMs":0`, 1),
		"negative": strings.Replace(string(good), `"headerMs":15000`, `"headerMs":-1`, 1),
		"long":     strings.Replace(string(good), `"tunnelIdleMs":300000`, `"tunnelIdleMs":86400001`, 1),
		"count":    strings.Replace(string(good), `"routeConnections":16`, `"routeConnections":1025`, 1),
		"native":   strings.Replace(string(good), `"nativeStartupMs":35000`, `"nativeStartupMs":30000`, 1),
		"header":   strings.Replace(string(good), `"headerBytes":8192`, `"headerBytes":1023`, 1),
		"headers":  strings.Replace(string(good), `"headerBytes":8192`, `"headerBytes":65537`, 1),
		"refusals": strings.Replace(string(good), `"refusalKeys":32`, `"refusalKeys":0`, 1),
		"window":   strings.Replace(string(good), `"refusalWindowMs":30000`, `"refusalWindowMs":0`, 1),
		"query":    strings.Replace(string(good), `"packetDnsQueryMs":3000`, `"packetDnsQueryMs":0`, 1),
		"text":     strings.Replace(string(good), `"applyMs":5000`, `"applyMs":"5000"`, 1),
		"trailing": string(good) + `{}`,
		"array":    `[]`,
	} {
		if _, err := Decode(json.RawMessage(document)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestSetChangesCurrent(t *testing.T) {
	t.Cleanup(func() { Set(Default) })
	changed := Default
	changed.DialMs = 1234
	Set(changed)
	if Current().DialMs != 1234 || Duration(Current().DialMs).Milliseconds() != 1234 {
		t.Fatal("Set did not apply")
	}
}
