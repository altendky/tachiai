package main

import "strings"

// openConnectFields is a saved OpenConnect route, as the app's importers
// write it (app-route-profile.ts, OpenConnectRouteProtocol.kt):
//
//	[OpenConnect]
//	Server=https://host:port/path
//	Bootstrap=IPv4
//	<ca> PEM </ca> <cert> PEM </cert> <key> PEM </key>
//
// Only that canonical form is accepted; the importers have already checked
// each value. PEM values keep Android's form: their lines, each ending "\n".
type openConnectFields struct {
	server, bootstrap, ca, certificate, key string
}

func parseOpenConnectProfile(profile string) (openConnectFields, bool) {
	lines := strings.Split(profile, "\n")
	if len(lines) < 3 || lines[0] != "[OpenConnect]" || !strings.HasPrefix(lines[1], "Server=https://") ||
		!strings.HasPrefix(lines[2], "Bootstrap=") || strings.ContainsAny(profile, "\r\x00") {
		return openConnectFields{}, false
	}
	fields := openConnectFields{server: strings.TrimPrefix(lines[1], "Server="), bootstrap: strings.TrimPrefix(lines[2], "Bootstrap=")}
	targets := []*string{&fields.ca, &fields.certificate, &fields.key}
	position := 3
	for index, name := range []string{"ca", "cert", "key"} {
		if position >= len(lines) || lines[position] != "<"+name+">" {
			return openConnectFields{}, false
		}
		first := position + 1
		for position = first; position < len(lines) && lines[position] != "</"+name+">"; position++ {
			if lines[position] == "" || strings.HasPrefix(lines[position], "<") {
				return openConnectFields{}, false
			}
		}
		if position >= len(lines) || position == first {
			return openConnectFields{}, false
		}
		*targets[index] = strings.Join(lines[first:position], "\n") + "\n"
		position++
	}
	if position != len(lines) || fields.server == "" || fields.bootstrap == "" {
		return openConnectFields{}, false
	}
	return fields, true
}
