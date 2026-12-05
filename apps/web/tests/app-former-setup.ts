// Records the former web setup stores wrote, kept to test their one-time
// migration into the setup bundle (#991). They were produced by the
// AppConfigStore and AppQualityStore of commit 5d32f8dd47183492124d78f790d02662fcac272d,
// run in a page: three instances (a second Twitch one with a custom name),
// saved routes, streams of each intent with availability, scheduled start and
// length, an episode choice, and quality preferences, one for a stream since
// removed. Keep them as written; they stand for records already on disk.
export const FORMER_SETUP = {
  "schema": 1,
  "providers": [
    {
      "id": "00000000-0000-0000-0000-000000000001",
      "service": "abema",
      "defaultName": "ABEMA",
      "customName": null,
      "routes": [
        "system",
        "66666666-7777-4888-8999-aaaaaaaaaaaa"
      ],
      "streams": [
        {
          "id": "75bd57ba-c5fc-3463-bd77-095104506aa6",
          "title": "ABEMA · News · Live",
          "resource": {
            "kind": "channel",
            "identity": "abema-news",
            "intent": "CHANNEL"
          },
          "availability": "UNKNOWN"
        },
        {
          "id": "c1d2e3f4-0000-4000-8000-000000000001",
          "title": "ABEMA大相撲2026",
          "resource": {
            "kind": "series",
            "identity": "189-85",
            "intent": "COLLECTION"
          },
          "availability": "AVAILABLE"
        },
        {
          "id": "c1d2e3f4-0000-4000-8000-000000000002",
          "title": "十一日目 幕内",
          "resource": {
            "kind": "slot",
            "identity": "sumo/abc123",
            "intent": "BROADCAST"
          },
          "availability": "UPCOMING",
          "scheduledStartMs": 1800000000000,
          "durationSeconds": 7200
        }
      ]
    },
    {
      "id": "00000000-0000-0000-0000-000000000002",
      "service": "twitch",
      "defaultName": "Twitch",
      "customName": null,
      "routes": [
        "system"
      ],
      "streams": [
        {
          "id": "2c20ce41-4509-3e0e-9fb0-70b587271f95",
          "title": "Izgonnabemei · Live",
          "resource": {
            "kind": "broadcaster",
            "identity": "100000001",
            "intent": "CHANNEL"
          },
          "availability": "LIVE"
        },
        {
          "id": "a26c30c2-1f45-34c1-a8f2-e5c6b1da6a09",
          "title": "Twitch · Rocket League · Replay",
          "resource": {
            "kind": "video",
            "identity": "2080217716",
            "intent": "VIDEO"
          },
          "availability": "EXPIRED",
          "durationSeconds": 5400
        }
      ]
    },
    {
      "id": "4f128de7-8ac4-4de7-a406-cc957979098b",
      "service": "twitch",
      "defaultName": "Twitch 2",
      "customName": "Late night",
      "routes": [
        "11111111-2222-4333-8444-555555555555",
        "system"
      ],
      "streams": [
        {
          "id": "c1d2e3f4-0000-4000-8000-000000000003",
          "title": "Virtual Japan · Live",
          "resource": {
            "kind": "broadcaster",
            "identity": "123",
            "intent": "CHANNEL"
          },
          "availability": "OFFLINE"
        }
      ]
    }
  ],
  "assignments": {
    "A": {
      "itemId": "c1d2e3f4-0000-4000-8000-000000000001",
      "instanceId": "00000000-0000-0000-0000-000000000001",
      "episode": {
        "collection": {
          "kind": "series",
          "identity": "189-85",
          "intent": "COLLECTION"
        },
        "episode": {
          "kind": "episode",
          "identity": "189-85_s1_p1",
          "intent": "VIDEO"
        },
        "title": "初日"
      }
    },
    "B": {
      "itemId": "c1d2e3f4-0000-4000-8000-000000000003",
      "instanceId": "4f128de7-8ac4-4de7-a406-cc957979098b"
    }
  }
} as const;

// The former `tachiai-app-quality` / `defaults` / `record` value.
export const FORMER_QUALITY = {
  "schema": 1,
  "defaults": {
    "00000000-0000-0000-0000-000000000002:a26c30c2-1f45-34c1-a8f2-e5c6b1da6a09": {
      "video": {
        "kind": "video",
        "codec": "AVC",
        "bitrateBps": 6000000,
        "width": 1920,
        "height": 1080
      },
      "audio": {
        "kind": "audio",
        "codec": "AAC",
        "channelCount": 2,
        "sampleRateHz": 48000
      }
    },
    "00000000-0000-0000-0000-000000000001:75bd57ba-c5fc-3463-bd77-095104506aa6": {
      "video": {
        "kind": "video",
        "codec": "AVC",
        "width": 1280,
        "height": 720
      },
      "audio": null
    },
    "00000000-0000-0000-0000-000000000002:dddddddd-0000-4000-8000-000000000009": {
      "video": {
        "kind": "video",
        "codec": "AVC",
        "bitrateBps": 1000000,
        "width": 640,
        "height": 360
      },
      "audio": null
    }
  }
} as const;
