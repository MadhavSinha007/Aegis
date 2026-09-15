# Automated organization privacy pipeline

Aegis classifies every connected chat turn inside the extension before choosing a route. Ordinary conversation stays in shared local Qwen chat. Navigation goes to the browser agent. Inspect and act instructions enter the extension-owned page pipeline automatically; the “Act on page” controls remain optional permission controls and do not select the privacy route.

For inspect and act requests, the content script resolves form fields and organization rules locally. It emits only opaque field references, enum kinds, sensitivity tiers, local-value booleans, and disclosure decisions. Raw page text, current field values, labels, selectors, URLs, DOM, screenshots, image bytes, and image metadata are absent from Schema A. Inspection completes after the sanitized scan without calling the planner or inventing an action.

Organization administrators configure custom categories in the extension options page. Each rule has a name, LOW/HIGH/CRITICAL severity, and either a bounded regular expression or content-type matcher. Rules are stored in `chrome.storage.local` and evaluated without an LLM. Invalid stored rules are discarded while conservative built-ins remain active.

Coordinates are a built-in HIGH category. Decimal pairs and DMS notation are recognized locally; ordinary dates, versions, prices, and single numbers are negative examples. A coordinate value is held behind `COORD_1`, disclosed to the planner only as the `coordinate` enum, checked by the local validator, and resolved once immediately before an approved DOM write.

Embedded and attached images default to REMOVE. The scan records a category and count while excluding image pixels, URLs, alt text, and other metadata. Small or explicitly marked presentation chrome is ignored. Image content classification is deferred; no model is asked to decide whether an image is sensitive.

The demo page is `/fixture/org-policy`. Its review trace is `fixtures/org-policy/results/full-loop-trace.json`. The trace shows mixed PII, coordinate, and image handling through detection, disclosure, and clean inspection completion without including the fixture’s raw values.

User feedback distinguishes three outcomes: “No actionable fields exist on this page,” a list of detected categories lacking saved values, and “The page could not be scanned” with a bounded local diagnostic. Malformed planner output continues to fail closed at the ActionPlan validator.
