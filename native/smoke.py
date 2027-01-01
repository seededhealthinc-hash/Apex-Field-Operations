"""Offline WebView content smoke test. Run from native after prepare.sh."""
from playwright.sync_api import expect, sync_playwright
import os
from urllib.parse import urlsplit


def check_typing_fallback(page):
    # Exercise both offline fallbacks without prompting for a real microphone.
    page.add_init_script("""
        delete window.SpeechRecognition;
        delete window.webkitSpeechRecognition;
        Object.defineProperty(navigator, 'mediaDevices', {
            value: sessionStorage.mockMic === 'denied' ? {
                getUserMedia: async () => { throw new DOMException('Denied', 'NotAllowedError'); }
            } : undefined
        });
    """)
    notes = page.get_by_role('textbox', name='Job Scope & Parts')
    for mode, message in [('unsupported', 'Voice not supported'), ('denied', 'Mic blocked')]:
        page.evaluate('mode => sessionStorage.mockMic = mode', mode)
        page.reload()
        expect(page.locator('#view-intake')).to_be_visible()
        notes.fill('Replace tap')
        page.get_by_role('button', name='Start or stop voice dictation').tap(timeout=3000)
        expect(page.locator('#recordingStatus')).to_contain_text(message)
        expect(notes).to_have_value('Replace tap')
        notes.tap(timeout=3000)
        expect(notes).to_be_focused()
        page.keyboard.press('End')
        page.keyboard.type(' washer')
        expect(notes).to_have_value('Replace tap washer')


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv('CHROMIUM'))
    for width, height in [(320,568), (375,812), (430,932), (844,390)]:
        page = browser.new_page(viewport=dict(width=width, height=height),
                                is_mobile=True, has_touch=True, service_workers='block')
        errors = []
        page.on('pageerror', lambda error: errors.append(error))
        page.route('**/*', lambda route: route.abort())
        page.route('http://localhost/index.html', lambda route: route.fulfill(path='app/index.html'))
        page.route('http://localhost/preview/**', lambda route: route.fulfill(
            path='app' + urlsplit(route.request.url).path))
        page.goto('http://localhost/index.html')
        assert page.get_by_role('button', name='Start or stop voice dictation').is_visible()
        for tab in ['quotes', 'route', 'settings', 'intake']:
            button = page.locator(f'button[data-tab="{tab}"]')
            assert button.get_attribute('aria-label')
            button.tap(timeout=3000)
            assert page.locator(f"#view-{tab}").is_visible()
            assert page.locator("section[id^=view-]:visible").count() == 1
            assert 'active' in button.get_attribute('class').split()
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), (width,tab)
        page.get_by_role('link', name='Try the redesign').tap(timeout=3000)
        for tab in ['dispatch', 'quotes', 'holds', 'route', 'settings']:
            page.locator(f'nav.appbar a[href="{tab}.html"]').tap(timeout=3000)
            page.wait_for_url(f'**/preview/app/{tab}.html', timeout=3000)
            assert 'fixture data' in page.locator('.preview-bar').inner_text(timeout=2000).lower()
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), (width,tab)
        page.get_by_role('link', name='Back to Apex').tap(timeout=3000)
        page.wait_for_url('http://localhost/index.html', timeout=3000)
        assert page.locator('#view-intake').is_visible()
        check_typing_fallback(page)
        assert not errors, errors
        print(width, height, 'navigation and width OK')
        print(width, height, 'reload and typing fallback OK (simulated unsupported and denied mic)')
        page.close()
    browser.close()
