"""Capture the Feishu console in Chinese and English.

Language is switched by clicking the host's own Language control
(sidebar-foot settings row -> Language pill -> menu item), which is the same
path a user takes. The status read is mocked so a bound session renders without
contacting Feishu.

Usage:
    python capture_locales.py <authenticated-url> <output-dir>
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

CARD = '.dshFeishu_card'
PANEL = '[role="dialog"][aria-label]'

BOUND = {
    "sessionId": "s", "configured": True, "enabled": True, "state": "connected",
    "pairing": None,
    "binding": {"appId": "cli_a1b2c3d4e5", "botOpenId": "ou_probe", "botName": "build-bot",
                "chatId": "oc_group_9f8e7d", "allowBotMentions": False,
                "automationTier": "B", "createdAt": "2026-12-01T00:00:00.000Z"},
    "counts": {"received": 12, "accepted": 9, "filtered": 3, "errors": 0},
    "filterReasons": {"no_bot_mention": 2, "other_chat": 1},
    "jobs": {"total": 9, "pending": 2, "replied": 7},
    "failed": [], "lastError": None, "startedAt": "2026-12-01T00:00:00.000Z",
}


def set_language(page, language: str) -> bool:
    """Switch the active locale through the host's Language row."""
    # The sidebar-foot row is the last "More"/"更多" button in the left column.
    trigger = page.locator('button:has-text("更多"), button:has-text("More")').last
    if trigger.count() == 0 or not trigger.is_visible():
        return False
    trigger.click()
    page.wait_for_timeout(1400)

    # Inside settings, the Language pill shows the active language's own name.
    pills = page.locator('button[aria-haspopup="menu"]')
    for index in range(pills.count()):
        node = pills.nth(index)
        if not node.is_visible():
            continue
        if (node.inner_text() or '').strip() in ('中文', 'English', '简体中文'):
            node.click()
            page.wait_for_timeout(700)
            break

    items = page.locator('[role="menuitem"], [role="option"]')
    for index in range(items.count()):
        text = items.nth(index).inner_text()
        if language == 'en' and 'English' in text:
            items.nth(index).click()
            page.wait_for_timeout(1800)
            return True
        if language == 'zh' and ('中文' in text or 'Chinese' in text):
            items.nth(index).click()
            page.wait_for_timeout(1800)
            return True
    return False


def open_session(page) -> None:
    for selector in ('button[aria-label="新建会话"]', 'button[aria-label="New session"]'):
        node = page.locator(selector)
        if node.count() > 0 and node.first.is_visible():
            node.first.click()
            page.wait_for_timeout(1400)
            return


def main() -> int:
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    url, out_dir = sys.argv[1], Path(sys.argv[2])
    out_dir.mkdir(parents=True, exist_ok=True)
    results: dict[str, object] = {}

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1400, "height": 950})
        page = context.new_page()
        body = json.dumps({"ok": True, "status": BOUND}, ensure_ascii=False)
        page.route("**/dsh-feishu/status*", lambda route: route.fulfill(
            status=200, content_type="application/json; charset=utf-8", body=body))
        page.goto(url, wait_until="networkidle", timeout=60_000)
        page.wait_for_timeout(2500)

        for language in ('zh', 'en'):
            switched = set_language(page, language)
            html_lang = page.evaluate("document.documentElement.lang")
            print(f"LANG {language} switched={switched} html.lang={html_lang}", flush=True)

            # Leave settings and make sure a session is open.
            page.keyboard.press('Escape')
            page.wait_for_timeout(700)
            open_session(page)

            card = page.locator(CARD)
            if card.count() == 0:
                print(f"{language}: CARD NOT FOUND", flush=True)
                continue

            box = card.first.bounding_box()
            entry_shot = out_dir / f"i18n-entry-{language}.png"
            page.screenshot(path=str(entry_shot), clip={
                "x": max(0, box["x"] - 24), "y": max(0, box["y"] - 16),
                "width": min(1240, box["width"] + 48), "height": box["height"] + 32,
            })
            print(f"WROTE {entry_shot}", flush=True)

            card.first.click()
            page.wait_for_timeout(1100)
            if page.locator(PANEL).count() > 0:
                panel_shot = out_dir / f"i18n-panel-{language}.png"
                page.locator(PANEL).first.screenshot(path=str(panel_shot))
                print(f"WROTE {panel_shot}", flush=True)
                results[language] = {
                    "htmlLang": html_lang,
                    "entry": card.first.inner_text().replace("\n", " / "),
                    "panel": page.locator(PANEL).first.inner_text().replace("\n", " / ")[:500],
                }
                # Close the panel before switching language again.
                page.keyboard.press('Escape')
                page.wait_for_timeout(600)

        print("RESULTS " + json.dumps(results, ensure_ascii=False), flush=True)
        browser.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
