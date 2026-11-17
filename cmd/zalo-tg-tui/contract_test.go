package main

import (
 "encoding/json"
 "os"
 "testing"
)

func TestTypeScriptEnvelopeContract(t *testing.T) {
 data, err := os.ReadFile("../../tests/fixtures/terminal-envelope.json")
 if err != nil { t.Fatal(err) }
 var event envelope
 if err := json.Unmarshal(data, &event); err != nil { t.Fatal(err) }
 if event.Type != "event" || event.State.Bridge != "online" || event.State.Users != 2 || event.State.Topics != 3 || event.Event == nil || event.Event.Message != "fixture" || event.Event.Tone != "success" { t.Fatalf("invalid TS contract: %+v", event) }
}
