package routespike

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"embed"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
)

// The clear test clip (16 s, 320x180, a 660 Hz beep each second), made with
// ffmpeg 9.0.2:
//
//	ffmpeg -f lavfi -i testsrc2=size=320x180:rate=25:duration=16
//	  -f lavfi -i sine=frequency=660:beep_factor=4:sample_rate=44100:duration=16
//	  -c:v libx264 -profile:v baseline -level 3.0 -pix_fmt yuv420p -b:v 120k
//	  -maxrate 150k -bufsize 300k -g 50 -keyint_min 50 -sc_threshold 0
//	  -c:a aac -b:a 48k -ac 2 -f hls -hls_time 4 -hls_playlist_type vod
//	  -hls_segment_type mpegts -hls_segment_filename segment-%d.mpegts clip.m3u8
//
// The low-* segments are the same with a 330 Hz beep and -vf hue=h=120, to
// tell two videos apart by ear and eye. fragmented.mp4 is the first clip again
// for Media Source: -c copy into an ordinary .mp4, then -c copy
// -movflags frag_keyframe+empty_moov+default_base_moof.
//
//go:embed media/*.mpegts media/fragmented.mp4
var media embed.FS

const (
	clipSegments   = 4
	segmentSeconds = 4
	windowSegments = 6
	// A replay is the clip over and over for an hour, more than a player
	// buffers of a clip this small.
	replaySegments = 900
	// How many repeats share a key in a "rotate" replay: about four minutes.
	// A live clip changes keys at every repeat.
	replayKeyRepeats = 16
)

//go:embed player.html
var playerPage []byte

// hls.js 1.7.5, the light build, unchanged from its npm package (integrity
// sha512-QeE7+eC4fQ5LoeUbfg86tf6M5Nr9LMPMtRCRN42SsKM7AAKGjNULFFlWfKlNZDtBbFBmwQ8VM/pKIcx7TvNE5g==).
// Apache License 2.0: hls/LICENSE.
//
//go:embed hls/hls.light.min.js
var hlsScript []byte

// PlayerPage is the test page, for an app that serves it to its own web view.
func PlayerPage() []byte { return playerPage }

// HlsScript is the hls.js the test page can load.
func HlsScript() []byte { return hlsScript }

// origin serves the clip as endless AES-128 live HLS in two spellings: a form
// starting "rel" uses only relative URIs, one starting "abs" only absolute
// ones on three hosts. In both, every third segment is a redirect to another
// host. Absolute URIs stay in the domain the playlist was asked for in.
//
// Further words in a form: "clear" leaves the clip unencrypted, "low" plays
// the low beep, and "keyloop", "keynet" and "keyhttps" move only the key, to a
// name that resolves to this device, to a public address nobody answers at, or
// to a public HTTPS host. "keyblock" moves it to a name of its own, for a DNS
// profile to block. "keydata" puts the key itself in the playlist and
// "keyscheme" puts it at a scheme the app serves. "rotate" changes the
// key as the clip goes on, so that a long play or a far seek asks for another.
// "replay" is a finished one-hour recording instead of a live window, and "nocors"
// leaves out the headers that let another origin's page read the parts. Any
// other word only tells viewers apart in the counts.
type origin struct {
	server  *http.Server
	counts  *counters
	domain  string
	key     []byte
	clip    [clipSegments][]byte
	low     [clipSegments][]byte
	started time.Time
}

const (
	// PublicKeyHost resolves everywhere to 192.0.2.1, an address reserved for
	// documentation, so a direct request for it reaches nobody.
	PublicKeyHost = "key.192.0.2.1.nip.io"
	// An ordinary small file on the public test host. It is not a key: only
	// the way it is asked for matters.
	httpsKey = "https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_16x9/bipbop_16x9_variant.m3u8"
)

func absolute(r *http.Request) bool { return strings.HasPrefix(r.PathValue("form"), "abs") }

func has(r *http.Request, word string) bool {
	return slices.Contains(strings.Split(r.PathValue("form"), "-"), word)
}

// KeyScheme is the scheme "keyscheme" playlists name their keys with.
const KeyScheme = "tachiaikey"

// keyIndex is which key a media sequence number is encrypted with.
func keyIndex(r *http.Request, sequence int) int {
	if !has(r, "rotate") {
		return 0
	}
	if has(r, "replay") {
		return sequence / (clipSegments * replayKeyRepeats)
	}
	return sequence / clipSegments
}

// keyAt derives one of the origin's keys. Nothing outside this process's own
// clips was ever encrypted with them.
func (o *origin) keyAt(index int) []byte {
	if index == 0 {
		return o.key
	}
	sum := sha256.Sum256(append(binary.BigEndian.AppendUint64(nil, uint64(index)), o.key...))
	return sum[:aes.BlockSize]
}

// keyLine is the playlist's line for one key.
func (o *origin) keyLine(r *http.Request, index int) string {
	path := "key.bin"
	if index > 0 {
		path = fmt.Sprintf("key/%d.bin", index)
	}
	full := "/" + r.PathValue("form") + "/" + path
	key := path
	switch {
	case has(r, "clear"):
		return ""
	case has(r, "keydata"):
		key = "data:application/octet-stream;base64," + base64.StdEncoding.EncodeToString(o.keyAt(index))
	case has(r, "keyscheme"):
		key = KeyScheme + "://key" + full
	case has(r, "keyloop"):
		key = at("key."+o.domain, full)
	case has(r, "keyblock"):
		key = at("keyblock."+o.domain, full)
	case has(r, "keynet"):
		key = at(PublicKeyHost, full)
	case has(r, "keyhttps"):
		key = httpsKey
	case absolute(r):
		key = sibling(r, "key", full)
	}
	return fmt.Sprintf("#EXT-X-KEY:METHOD=AES-128,URI=\"%s\"\n", key)
}

// sibling is another of the origin's hosts, in the request's own domain.
func sibling(r *http.Request, name, path string) string {
	host, _, _ := strings.Cut(r.Host, ":")
	_, domain, _ := strings.Cut(host, ".")
	return at(name+"."+domain, path)
}

func newOrigin(counts *counters, domain string) (*origin, error) {
	o := &origin{counts: counts, domain: domain, key: make([]byte, 16), started: time.Now()}
	if _, err := rand.Read(o.key); err != nil {
		return nil, err
	}
	for index := range o.clip {
		var err error
		if o.clip[index], err = media.ReadFile(fmt.Sprintf("media/segment-%d.mpegts", index)); err != nil {
			return nil, err
		}
		if o.low[index], err = media.ReadFile(fmt.Sprintf("media/low-%d.mpegts", index)); err != nil {
			return nil, err
		}
	}
	fragmented, err := media.ReadFile("media/fragmented.mp4")
	if err != nil {
		return nil, err
	}
	mux := http.NewServeMux()
	for pattern, handler := range map[string]http.HandlerFunc{
		"GET /{form}/master.m3u8":    o.master,
		"GET /{form}/media.m3u8":     o.playlist,
		"GET /{form}/key.bin":        o.keyResponse,
		"GET /{form}/key/{name}":     o.keyResponse,
		"GET /{form}/segment/{name}": o.segment,
		"GET /{form}/moved/{name}":   o.moved,
	} {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			o.counts.add("form-"+r.PathValue("form"), 1)
			if !has(r, "nocors") {
				w.Header().Set("Access-Control-Allow-Origin", "*")
			}
			handler(w, r)
		})
	}
	mux.HandleFunc("GET /hls.js", func(w http.ResponseWriter, _ *http.Request) {
		o.counts.add("hls.js", 1)
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Write(hlsScript)
	})
	mux.HandleFunc("GET /player.html", func(w http.ResponseWriter, _ *http.Request) {
		o.counts.add("page", 1)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Write(playerPage)
	})
	mux.HandleFunc("GET /fragmented.mp4", func(w http.ResponseWriter, r *http.Request) {
		o.counts.add("fragmented", 1)
		o.counts.asked("fragmented", r)
		w.Header().Set("Content-Type", "video/mp4")
		w.Write(fragmented)
	})
	mux.HandleFunc("GET /ping", func(w http.ResponseWriter, r *http.Request) {
		o.counts.add("ping", 1)
		w.Header().Set("Access-Control-Allow-Origin", "*")
		fmt.Fprint(w, "ok")
	})
	mux.HandleFunc("GET /moved-ping", func(w http.ResponseWriter, r *http.Request) {
		o.counts.add("moved-ping", 1)
		w.Header().Set("Access-Control-Allow-Origin", "*")
		http.Redirect(w, r, sibling(r, "seg", "/ping"), http.StatusFound)
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		o.counts.add("other", 1)
		w.WriteHeader(http.StatusNotFound)
	})
	o.server = &http.Server{Handler: mux, ReadHeaderTimeout: 15 * time.Second}
	return o, nil
}

func at(host, path string) string { return "http://" + host + ":443" + path }

func (o *origin) hls(w http.ResponseWriter, body string) {
	w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
	w.Header().Set("Cache-Control", "no-store")
	fmt.Fprint(w, body)
}

func (o *origin) master(w http.ResponseWriter, r *http.Request) {
	o.counts.add("master", 1)
	o.counts.asked("playlist", r)
	uri := "media.m3u8"
	if absolute(r) {
		uri = sibling(r, "media", "/"+r.PathValue("form")+"/media.m3u8")
	}
	o.hls(w, "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=260000,RESOLUTION=320x180,CODECS=\"avc1.42c01e,mp4a.40.2\"\n"+uri+"\n")
}

func (o *origin) playlist(w http.ResponseWriter, r *http.Request) {
	o.counts.add("variant", 1)
	o.counts.asked("playlist", r)
	first := int(time.Since(o.started) / (segmentSeconds * time.Second))
	count, kind := windowSegments, ""
	if has(r, "replay") {
		first, count, kind = 0, replaySegments, "#EXT-X-PLAYLIST-TYPE:VOD\n"
	}
	current := keyIndex(r, first)
	var text strings.Builder
	// A discontinuity opens every repeat of the clip. The sequence counts the
	// ones that have already left the window.
	gone := (first + clipSegments - 1) / clipSegments
	fmt.Fprintf(&text, "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:%d\n#EXT-X-MEDIA-SEQUENCE:%d\n#EXT-X-DISCONTINUITY-SEQUENCE:%d\n%s",
		segmentSeconds+1, first, gone, kind+o.keyLine(r, current))
	for sequence := first; sequence < first+count; sequence++ {
		if sequence%clipSegments == 0 {
			text.WriteString("#EXT-X-DISCONTINUITY\n")
		}
		if index := keyIndex(r, sequence); index != current {
			current = index
			text.WriteString(o.keyLine(r, index))
		}
		path := "segment"
		if sequence%3 == 0 {
			path = "moved"
		}
		uri := fmt.Sprintf("%s/%d.ts", path, sequence)
		if absolute(r) {
			uri = sibling(r, "seg", "/"+r.PathValue("form")+"/"+uri)
		}
		fmt.Fprintf(&text, "#EXTINF:%d.0,\n%s\n", segmentSeconds, uri)
	}
	if has(r, "replay") {
		text.WriteString("#EXT-X-ENDLIST\n")
	}
	o.hls(w, text.String())
}

func (o *origin) keyResponse(w http.ResponseWriter, r *http.Request) {
	o.counts.add("key", 1)
	o.counts.asked("key", r)
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	index := 0
	if name := r.PathValue("name"); name != "" {
		var err error
		if index, err = strconv.Atoi(strings.TrimSuffix(name, ".bin")); err != nil || index < 0 {
			w.WriteHeader(http.StatusNotFound)
			return
		}
	}
	w.Write(o.keyAt(index))
}

func sequenceOf(r *http.Request) (int, bool) {
	sequence, err := strconv.Atoi(strings.TrimSuffix(r.PathValue("name"), ".ts"))
	return sequence, err == nil && sequence >= 0
}

// moved sends a segment request to another host.
func (o *origin) moved(w http.ResponseWriter, r *http.Request) {
	sequence, ok := sequenceOf(r)
	if !ok {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	o.counts.add("redirect", 1)
	o.counts.asked("redirect", r)
	o.counts.redirected(r.PathValue("form"), sequence)
	http.Redirect(w, r, sibling(r, "key", fmt.Sprintf("/%s/segment/%d.ts", r.PathValue("form"), sequence)), http.StatusFound)
}

// segment encrypts one repeat of the clip with the media sequence number as
// its IV, the HLS default.
func (o *origin) segment(w http.ResponseWriter, r *http.Request) {
	sequence, ok := sequenceOf(r)
	if !ok {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	kind := "segment"
	if strings.HasPrefix(r.Host, "key.") {
		kind = "segment-after-redirect"
		o.counts.followed(r.PathValue("form"), sequence)
	}
	o.counts.add(kind, 1)
	o.counts.asked("segment", r)
	body := o.clip[sequence%clipSegments]
	if has(r, "low") {
		body = o.low[sequence%clipSegments]
	}
	if !has(r, "clear") {
		var err error
		if body, err = encrypt(o.keyAt(keyIndex(r, sequence)), sequence, body); err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
	}
	w.Header().Set("Content-Type", "video/mp2t")
	w.Header().Set("Cache-Control", "no-store")
	w.Write(body)
}

func encrypt(key []byte, sequence int, clear []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	iv := make([]byte, aes.BlockSize)
	binary.BigEndian.PutUint64(iv[8:], uint64(sequence))
	padding := aes.BlockSize - len(clear)%aes.BlockSize
	body := append(append([]byte(nil), clear...), make([]byte, padding)...)
	for index := len(clear); index < len(body); index++ {
		body[index] = byte(padding)
	}
	cipher.NewCBCEncrypter(block, iv).CryptBlocks(body, body)
	return body, nil
}
