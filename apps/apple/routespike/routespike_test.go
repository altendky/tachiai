package routespike

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"encoding/base64"
	"encoding/binary"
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
	peer, err := StartPeer("", "first.example,"+domain)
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

// keyLines pairs each segment of a playlist with the key line before it.
func keyLines(playlist string) (segments, keys []string) {
	key := ""
	for _, line := range strings.Split(playlist, "\n") {
		if _, rest, found := strings.Cut(line, `URI="`); found {
			key, _, _ = strings.Cut(rest, `"`)
		} else if line != "" && !strings.HasPrefix(line, "#") {
			segments, keys = append(segments, line), append(keys, key)
		}
	}
	return segments, keys
}

func TestRotatedReplayDecryptsWithEachKeyForm(t *testing.T) {
	peer, route := startRoute(t)
	gateway := NewGateway(route.Port(), testUser, testPassword, true)
	defer gateway.Close()
	for _, form := range []string{"abs-rotate-replay", "abs-rotate-replay-keydata", "abs-rotate-replay-keyscheme"} {
		base := at(MediaHost, "/"+form+"/")
		_, playlist := get(t, gateway.Local(base+"media.m3u8"))
		if !strings.Contains(playlist, "#EXT-X-PLAYLIST-TYPE:VOD") || !strings.HasSuffix(playlist, "#EXT-X-ENDLIST\n") {
			t.Fatalf("%s: not a replay", form)
		}
		segments, keys := keyLines(playlist)
		if len(segments) != replaySegments {
			t.Fatalf("%s: %d segments", form, len(segments))
		}
		for _, sequence := range []int{0, 66, 899} {
			var key string
			switch uri := keys[sequence]; {
			case strings.HasPrefix(uri, "data:"):
				_, text, _ := strings.Cut(uri, ",")
				raw, err := base64.StdEncoding.DecodeString(text)
				if err != nil {
					t.Fatal(err)
				}
				key = string(raw)
			case strings.HasPrefix(uri, KeyScheme+"://key/"):
				_, key = get(t, gateway.Local(at(KeyHost, strings.TrimPrefix(uri, KeyScheme+"://key"))))
			default:
				_, key = get(t, uri)
			}
			block, err := aes.NewCipher([]byte(key))
			if err != nil {
				t.Fatalf("%s: key %d bytes", form, len(key))
			}
			_, body := get(t, segments[sequence])
			if len(body) == 0 || len(body)%aes.BlockSize != 0 {
				t.Fatalf("%s: segment %d has %d bytes", form, sequence, len(body))
			}
			iv := make([]byte, aes.BlockSize)
			binary.BigEndian.PutUint64(iv[8:], uint64(sequence))
			clear := []byte(body)
			cipher.NewCBCDecrypter(block, iv).CryptBlocks(clear, clear)
			if want := peer.origin.clip[sequence%clipSegments]; string(clear[:len(want)]) != string(want) {
				t.Errorf("%s: segment %d does not decrypt", form, sequence)
			}
		}
		if keys[0] == keys[66] {
			t.Errorf("%s: the key does not change", form)
		}
	}
	if forms := peer.Forms(); !strings.Contains(forms, "abs-rotate-replay: playlist 1 key 3 redirect 2 segment 3, ") {
		t.Errorf("forms %q", forms)
	}
}

func TestNoCorsFormLeavesTheHeaderOut(t *testing.T) {
	_, route := startRoute(t)
	client := &http.Client{Transport: NewGateway(route.Port(), testUser, testPassword, false).client}
	for form, want := range map[string]string{"abs": "*", "abs-nocors": ""} {
		answer, err := client.Get(at(KeyHost, "/"+form+"/key.bin"))
		if err != nil {
			t.Fatal(err)
		}
		answer.Body.Close()
		if got := answer.Header.Get("Access-Control-Allow-Origin"); got != want {
			t.Errorf("%s: %q", form, got)
		}
	}
}
