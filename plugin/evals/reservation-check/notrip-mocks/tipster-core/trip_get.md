---
type: fixed
---

{
  "ok": true,
  "partial": true,
  "data": {
    "trip": null,
    "active_trip_id": null,
    "trips": [],
    "unreadable": []
  },
  "errors": [
    {
      "code": "NOT_FOUND",
      "source": "ledger",
      "message": "No active trip. Give a trip_id from the trips list, or create a trip.",
      "retryable": false
    }
  ],
  "meta": {
    "fetched_at": "2026-12-07T10:00:00.000Z",
    "credits_used": 0,
    "cache_hit": false,
    "sources_ok": [
      "ledger"
    ],
    "sources_failed": []
  }
}
