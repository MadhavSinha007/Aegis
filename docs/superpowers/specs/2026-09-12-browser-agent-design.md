# Shared browser agent design

Approved scope: execute natural-language browser orders from both chat surfaces using local Qwen, preserve shared conversation, and report verified results. Ordinary navigation runs directly; consequential actions require confirmation. Browser security restrictions remain in force.

Architecture: the extension owns a bounded observe-plan-act loop and browser tools. The backend owns one conversation plus an exclusive browser-run lease and a strict JSON planner. Both interfaces invoke the same extension router. No arbitrary JavaScript from the model is executed. Page observations are untrusted data, sent only to local Qwen when a browser task requires them. The existing sanitized autofill path remains available.

Tools: open/navigate/search, tab list/switch/close, back/forward/reload, read/scroll, reference-based click/fill/select/press. Refresh observations between steps, pin targets, stop on errors/cancellation, and bound runs to 12 actions and four minutes. Password/file inputs, privileged browser pages, and CAPTCHA interaction require user takeover. Clicks, fills, select/press, and tab closing use explicit action confirmation; navigation/read/scroll do not.

Verification: strict planner validation and busy/reset cases; executor URL/ref/protected-input tests; browser tests for opening a site, multi-step form interaction, confirmation rejection, cancellation, shared history and absent connection.
