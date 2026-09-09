"""Synthetic protocol examples used only by tests."""
def request():
    target = '33333333-3333-4333-8333-333333333333'
    return {
        'protocol': 2,
        'taskId': '11111111-1111-4111-8111-111111111111',
        'observationId': '22222222-2222-4222-8222-222222222222',
        'target': target, 'fieldKind': 'shipping-address', 'valueRef': 'ADDRESS_1',
        'scene': {
            'pageKind': 'form', 'goal': 'fill-shipping-address',
            'controls': [{'target': target, 'fieldKind': 'shipping-address', 'state': 'empty'}],
            'privateCapabilities': [{'valueRef': 'ADDRESS_1', 'kind': 'address', 'available': True}],
            'localVision': {'status': 'passed', 'textPresence': 'detected',
                            'preview': 'local-only-best-effort', 'pixelsShared': False, 'ocrTextShared': False},
            'allowedActions': ['fill'],
        },
    }
