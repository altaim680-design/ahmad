# -*- coding: utf-8 -*-
"""Keep legacy page-title context values from colliding with layout arguments.

Several existing pages pass a template value named ``title`` to ``layout``.
Older layout wrappers eventually call the base layout with that value twice,
which raises ``TypeError: multiple values for argument 'title'``. Rename the
context key before delegating and update the matching template placeholder.
"""

import web_customer_statement_patch as base

core = base.core
_previous_layout = core.layout


def safe_layout(page_title, body, **ctx):
    if 'title' in ctx:
        ctx['page_context_title'] = ctx.pop('title')
        body = body.replace('{{title}}', '{{page_context_title}}')
        body = body.replace('{{ title }}', '{{ page_context_title }}')
    return _previous_layout(page_title, body, **ctx)


core.layout = safe_layout
