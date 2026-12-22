# User journeys

These journeys describe what Tipster must do for a user. Tests, ADRs and notes cite them by ID (J1 to J8).

The code for all eight journeys is on `main`, and offline tests cover each one, with two gaps. J6 is tested for Goa only. For an online booking in J7, the tests check only the skill text and the booking hook. The table gives the goal, so a detail can differ from what the code does today. J8 holds only in part: with no provider keys, Tipster gives no phone number and no call script. J5 has run live with a maintainer's keys. No complete live run of J1, J6, J7 or J8 is on record. [ROADMAP.md](../ROADMAP.md) says what is still open.

The names and amounts are examples. J4 shows the exact balances and settle-up that the J2 updates give.

| ID | Request | Expected output |
|---|---|---|
| J1 | `/tipster Goa next weekend` | Creates a trip in the ledger. A day-by-day itinerary: travel and stay options with fetched prices and links, trending places and events with evidence, and a booking status for each place. Every item shows its status (`idea`, `shortlisted`, `pending`, `booked`, `paid`). Ends with the checklist. |
| J2 | "Goa trip 19–21 Dec with Asha, Rohan, Meera and Kabir." Then "Asha paid ₹9,600 for flights for all 4." Then "Paid ₹4,200 for the Anjuna hostel, Rohan paid." | A trip with 4 members. Two `paid` items with payer, amount and equal split. Each update gets a one-line confirmation and an undo hint. An unclear item or an unknown name gets one question. |
| J3 | "What's still not booked?" | Checklist: **Done** (booked, paid) and **Not booked** (shortlisted, pending), each with the next action: a booking link, a reservation slot, or a phone number and call script. Ideas are listed apart. |
| J4 | "Who owes whom?" | Balances: Asha +₹6,150, Rohan +₹750, Meera −₹3,450, Kabir −₹3,450 (total ₹13,800, ₹3,450 each). Settle-up in 3 payments: Meera → Asha ₹3,450, Kabir → Asha ₹2,700, Kabir → Rohan ₹750. No payment links. |
| J5 | "Mumbai→Goa 12–15 Dec for 2: flights, a hostel near Anjuna, and trains or buses" | Flight and stay tables: price, currency, source, `fetched_at` (IST), freshness label and booking link. Trains and buses: route, timings if a source exists, IRCTC and redBus links, and "tell me the price after you book". |
| J6 | "What's on in Bengaluru this weekend?" | Events with date, venue and source (an event listing or 2 or more posts), then trending places with evidence. A footer lists the sources and the sources that failed. |
| J7 | "Can I book Toit, Indiranagar, Friday 8 pm for 4?" | `BOOKABLE_ONLINE` with provider and slots. Tipster books only after an explicit "yes" (SEC-1 in [decisions.md](decisions.md)), then records a `booked` item. Else `CALL_TO_BOOK` with the phone number (E.164) and a call script in English and Hindi. |
| J8 | Any journey with no provider keys | The ledger, the views, train and bus links, events and reservations work. Price, place and trend features that need a missing key are skipped, with a note on which key adds them. |
