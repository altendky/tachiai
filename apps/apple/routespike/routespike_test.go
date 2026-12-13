package routespike

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"net.fstab.tachiai/routebridge"
)

const (
	testUser     = "spike-user-0123456789"
	testPassword = "spike-password-0123456789"
	testRealm    = "spike-realm-0123456789"
)

// transport stands in for the shared model, which admits the profile in the
// app (revealRouteTransport).
func transport(t *testing.T, profile string) string {
	t.Helper()
	fields := map[string]string{}
	for _, line := range strings.Split(profile, "\n") {
		if name, value, found := strings.Cut(line, " = "); found {
			fields[name] = value
		}
	}
	key := func(name string) string {
		raw, err := base64.StdEncoding.DecodeString(fields[name])
		if err != nil {
			t.Fatal(err)
		}
		return hex.EncodeToString(raw)
	}
	host, portText, _ := strings.Cut(fields["Endpoint"], ":")
	port, _ := strconv.Atoi(portText)
	document, err := json.Marshal(map[string]any{
		"privateKey": key("PrivateKey"), "publicKey": key("PublicKey"), "presharedKey": nil,
		"endpointHost": host, "endpointPort": port, "addresses": []string{strings.TrimSuffix(fields["Address"], "/32")},
		"dns": []string{fields["DNS"]}, "mtu": 1280, "allowedIps": []string{fields["AllowedIPs"]}, "persistentKeepalive": nil,
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(document)
}

func startRoute(t *testing.T) (*Peer, *routebridge.Route) {
	t.Helper()
	peer, err := StartPeer("", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(peer.Close)
	route, err := routebridge.NewWireGuard(transport(t, peer.RevealProfile()), testUser, testPassword, testRealm,
		strings.Join([]string{MediaHost, SegmentHost, KeyHost}, ","))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { route.Close() })
	return peer, route
}

func get(t *testing.T, address string) (int, string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	request, _ := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	answer, err := http.DefaultClient.Do(request)
	if err != nil {
		return 0, ""
	}
	defer answer.Body.Close()
	body, _ := io.ReadAll(answer.Body)
	return answer.StatusCode, string(body)
}

// resolve finds the URI lines and the key of one playlist.
func uris(playlist string) (lines []string, key string) {
	for _, line := range strings.Split(playlist, "\n") {
		if line != "" && !strings.HasPrefix(line, "#") {
			lines = append(lines, line)
		}
		if _, rest, found := strings.Cut(line, `URI="`); found {
			key, _, _ = strings.Cut(rest, `"`)
		}
	}
	return lines, key
}

func TestGatewayCarriesTheRelativeClipUnchanged(t *testing.T) {
	peer, route := startRoute(t)
	gateway := NewGateway(route.Port(), testUser, testPassword, false)
	defer gateway.Close()
	base, err := gateway.address(at(MediaHost, "/rel/"))
	if err != nil {
		t.Fatal(err)
	}
	status, master := get(t, base+"master.m3u8")
	variants, _ := uris(master)
	if status != 200 || len(variants) != 1 {
		t.Fatalf("master %d, variants %d", status, len(variants))
	}
	_, playlist := get(t, base+variants[0])
	segments, key := uris(playlist)
	if len(segments) != windowSegments {
		t.Fatalf("segments %d", len(segments))
	}
	if status, body := get(t, base+key); status != 200 || len(body) != 16 {
		t.Fatalf("key %d, %d bytes", status, len(body))
	}
	for _, segment := range segments {
		if status, body := get(t, base+segment); status != 200 || len(body)%16 != 0 || len(body) == 0 {
			t.Fatalf("segment %d, %d bytes", status, len(body))
		}
	}
	for name, want := range map[string]int64{"master": 1, "variant": 1, "key": 1, "segment": 4, "redirect": 2, "segment-after-redirect": 2} {
		if got := peer.Count(name); got != want {
			t.Errorf("%s = %d, want %d (%s)", name, got, want, peer.Report())
		}
	}
}

func TestGatewayMapsAbsoluteUrisOnlyWhenAsked(t *testing.T) {
	_, route := startRoute(t)
	for _, mapping := range []bool{false, true} {
		gateway := NewGateway(route.Port(), testUser, testPassword, mapping)
		defer gateway.Close()
		address, err := gateway.address(at(MediaHost, "/abs/media.m3u8"))
		if err != nil {
			t.Fatal(err)
		}
		_, playlist := get(t, address)
		if escaped := strings.Contains(playlist, ".spike.test"); escaped == mapping {
			t.Errorf("mapping %v leaves absolute URIs: %v", mapping, escaped)
		}
		segments, _ := uris(playlist)
		if status, _ := get(t, segments[0]); (status == 200) != mapping {
			t.Errorf("mapping %v: segment status %d", mapping, status)
		}
	}
}

func TestStoppedRouteServesNothing(t *testing.T) {
	peer, route := startRoute(t)
	gateway := NewGateway(route.Port(), testUser, testPassword, false)
	defer gateway.Close()
	address, _ := gateway.address(at(MediaHost, "/ping"))
	if status, body := get(t, address); status != 200 || body != "ok" {
		t.Fatalf("ping %d", status)
	}
	route.Close()
	peer.Reset()
	if status, _ := get(t, address); status != http.StatusBadGateway {
		t.Errorf("ping after stop %d", status)
	}
	if report := peer.Report(); report != "" {
		t.Errorf("peer saw %s", report)
	}
}

func TestPeerReturnsOnTheSamePort(t *testing.T) {
	peer, route := startRoute(t)
	gateway := NewGateway(route.Port(), testUser, testPassword, false)
	defer gateway.Close()
	address, _ := gateway.address(at(MediaHost, "/ping"))
	if status, _ := get(t, address); status != 200 {
		t.Fatalf("ping %d", status)
	}
	if err := peer.SetUp(false); err != nil {
		t.Fatal(err)
	}
	gateway.client.CloseIdleConnections()
	if status, _ := get(t, address); status == 200 {
		t.Error("ping answered while the peer was down")
	}
	if err := peer.SetUp(true); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(40 * time.Second)
	for {
		if status, _ := get(t, address); status == 200 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("route did not recover")
		}
		time.Sleep(time.Second)
	}
}

func TestSecondDomainIsServedInsideTheTunnel(t *testing.T) {
	const domain = "loopback.example"
	peer, err := StartPeer("", domain)
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	route, err := routebridge.NewWireGuard(transport(t, peer.RevealProfile()), testUser, testPassword, testRealm,
		"media."+domain+",seg."+domain+",key."+domain)
	if err != nil {
		t.Fatal(err)
	}
	defer route.Close()
	gateway := NewGateway(route.Port(), testUser, testPassword, true)
	defer gateway.Close()
	_, playlist := get(t, gateway.Local(at("media."+domain, "/abs-one/media.m3u8")))
	segments, key := uris(playlist)
	for _, uri := range append(segments, key) {
		if status, _ := get(t, uri); status != 200 {
			t.Fatalf("status %d", status)
		}
	}
	// The playlist, the key, six segments and two followed redirects.
	if got := peer.Count("form-abs-one"); got != 10 {
		t.Errorf("form count %d (%s)", got, peer.Report())
	}
	if !strings.Contains(peer.Report(), "redirected-segments=2 never-followed=0") {
		t.Errorf("redirects: %s", peer.Report())
	}
}

func TestFormsMoveTheKeyAndLeaveTheClipClear(t *testing.T) {
	const domain = "loopback.example"
	peer, err := StartPeer("", domain)
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	route, err := routebridge.NewWireGuard(transport(t, peer.RevealProfile()), testUser, testPassword, testRealm,
		strings.Join([]string{MediaHost, SegmentHost, KeyHost, PublicKeyHost, "key." + domain}, ","))
	if err != nil {
		t.Fatal(err)
	}
	defer route.Close()
	gateway := NewGateway(route.Port(), testUser, testPassword, false)
	defer gateway.Close()
	for form, want := range map[string]string{
		"abs":          at(KeyHost, "/abs/key.bin"),
		"abs-keyloop":  at("key."+domain, "/abs-keyloop/key.bin"),
		"abs-keynet":   at(PublicKeyHost, "/abs-keynet/key.bin"),
		"abs-keyhttps": httpsKey,
	} {
		_, playlist := get(t, gateway.Local(at(MediaHost, "/"+form+"/media.m3u8")))
		segments, key := uris(playlist)
		if key != want {
			t.Errorf("%s: unexpected key host", form)
		}
		for _, segment := range segments {
			if !strings.HasPrefix(segment, at(SegmentHost, "/")) {
				t.Errorf("%s: a segment moved", form)
			}
		}
	}
	peer.Reset()
	for _, host := range []string{"key." + domain, PublicKeyHost} {
		if status, _ := get(t, gateway.Local(at(host, "/abs/key.bin"))); status != 200 {
			t.Errorf("key status %d", status)
		}
	}
	if detail := peer.Detail(); !strings.HasPrefix(detail, "key by Go-http-client on ") {
		t.Errorf("detail %q", detail)
	}
	_, playlist := get(t, gateway.Local(at(MediaHost, "/rel-clear-low/media.m3u8")))
	if strings.Contains(playlist, "EXT-X-KEY") {
		t.Error("the clear form names a key")
	}
	_, body := get(t, gateway.Local(at(MediaHost, "/rel-clear-low/segment/4.ts")))
	want, err := media.ReadFile("media/low-0.mpegts")
	if err != nil || body != string(want) {
		t.Error("the clear low segment is not the clip itself")
	}
}
