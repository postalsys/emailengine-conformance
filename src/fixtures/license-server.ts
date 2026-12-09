// The fake license server and release feed. The build is pointed at it with
// EENGINE_LICENSE_SERVER_URL and EENGINE_RELEASE_INFO_URL, so license validation, trial requests and
// the update check are recorded as a surface instead of reaching the internet.

import { startRecordingServer, type RecordingServer } from './recording-server.ts';

/** Where the release feed is served on the fake server */
export const RELEASE_PATH = '/releases/latest';

/**
 * Starts the fake server. Validation succeeds with no change to the license, a trial is refused
 * (a run never takes one), no plan is offered, and the release feed names an old version, so no
 * update is offered
 */
export function startLicenseServer(): Promise<RecordingServer> {
    return startRecordingServer({
        'POST /licenses/validate': () => ({ status: 200, body: {} }),
        'POST /licenses/trial': () => ({ status: 403, body: { error: 'Trials are not issued to test runs', code: 'TrialRefused' } }),
        // the plans an unlicensed instance is offered when its license page is opened: none in a run
        'POST /licenses/offers': () => ({ status: 200, body: { developer: false, starter: false, url: null } }),
        [`GET ${RELEASE_PATH}`]: () => ({
            status: 200,
            body: { tag_name: 'v0.0.0', name: 'v0.0.0', html_url: 'https://example.invalid/releases/v0.0.0', published_at: '2020-01-01T00:00:00Z', body: '' }
        })
    });
}
