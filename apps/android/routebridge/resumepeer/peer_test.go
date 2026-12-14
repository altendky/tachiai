package resumepeer

import (
	"bufio"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"net.fstab.tachiai/routebridge"
)

// As the app makes them.
var user, password, realm = strings.Repeat("u", 32), strings.Repeat("p", 32), strings.Repeat("r", 32)

// transport gives the peer's file as the model's transport values.
func transport(t *testing.T, profile string) string {
	t.Helper()
	value := func(name string) string {
		return regexp.MustCompile(`(?m)^` + name + ` = (.*)$`).FindStringSubmatch(profile)[1]
	}
	key := func(name string) string {
		raw, err := base64.StdEncoding.DecodeString(value(name))
		if err != nil {
			t.Fatal(err)
		}
		return hex.EncodeToString(raw)
	}
	_, port, _ := net.SplitHostPort(value("Endpoint"))
	number, _ := strconv.Atoi(port)
	document, err := json.Marshal(map[string]any{
		"privateKey": key("PrivateKey"), "publicKey": key("PublicKey"), "presharedKey": nil,
		"addresses": []string{clientAddress.String()}, "dns": []string{serverAddress.String()}, "mtu": 1280,
		"endpointHost": "127.0.0.1", "endpointPort": number, "allowedIps": []string{"0.0.0.0/0"},
		"persistentKeepalive": nil,
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(document)
}

func ask(port int) error {
	client, err := net.Dial("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		return err
	}
	defer client.Close()
	client.SetDeadline(time.Now().Add(15 * time.Second))
	login := base64.StdEncoding.EncodeToString([]byte(user + ":" + password))
	fmt.Fprintf(client, "CONNECT %s:443 HTTP/1.1\r\nHost: %s:443\r\nProxy-Authorization: Basic %s\r\n\r\n", Host, Host, login)
	reader := bufio.NewReader(client)
	for _, send := range []string{"", "GET / HTTP/1.1\r\nHost: " + Host + "\r\nConnection: close\r\n\r\n"} {
		client.Write([]byte(send))
		method := http.MethodGet
		if send == "" {
			method = http.MethodConnect
		}
		answer, err := http.ReadResponse(reader, &http.Request{Method: method})
		if err != nil {
			return err
		}
		if answer.StatusCode != http.StatusOK {
			return fmt.Errorf("status %d", answer.StatusCode)
		}
	}
	return nil
}

func TestARouteReachesThePeerAlsoAfterEitherRestarts(t *testing.T) {
	peer, err := StartPeer()
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	for start := int64(1); start <= 2; start++ {
		engine, err := routebridge.NewWireGuardEngine(transport(t, peer.RevealProfile()))
		if err != nil {
			t.Fatal(err)
		}
		route, err := engine.Lease(user, password, realm, Host)
		if err != nil {
			t.Fatal(err)
		}
		for use := int64(0); use < 2; use++ {
			if err := ask(route.Port()); err != nil {
				t.Fatalf("start %d use %d: %v", start, use, err)
			}
			if err := peer.Restart(); err != nil {
				t.Fatal(err)
			}
		}
		if got := peer.Answered(); got != 2*start {
			t.Fatalf("answered %d", got)
		}
		if err := engine.Close(); err != nil {
			t.Fatal(err)
		}
		if ask(route.Port()) == nil {
			t.Fatal("a closed engine's route answered")
		}
	}
}
