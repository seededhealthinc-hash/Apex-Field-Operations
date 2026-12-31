"""Offline WebView content smoke test. Run from native after prepare.sh."""
from playwright.sync_api import sync_playwright
import os

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv('CHROMIUM'))
    for width, height in [(320,568), (375,812), (430,932), (844,390)]:
        page = browser.new_page(viewport=dict(width=width, height=height),
                                is_mobile=True, has_touch=True, service_workers='block')
        errors = []
        page.on('pageerror', lambda error: errors.append(error))
        page.route('**/*', lambda route: route.abort())
        page.route('http://localhost/index.html', lambda route: route.fulfill(path='app/index.html'))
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
        assert not errors, errors
        print(width, height, 'navigation and width OK')
        page.close()
    browser.close()
