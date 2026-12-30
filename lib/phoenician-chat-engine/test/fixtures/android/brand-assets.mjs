import { rendererBrand as rendererView } from '../../../desktop/rendererBrand.js';
import { imageMaxBytes } from '../../../src/engine/media.js';
import { FIXTURE_BRAND } from './brand.js';

export const APP_ID = 'chat.phoenician.engine.fixture';

export const nodeEntry = 'test/fixtures/android/main.js';

export const rendererBrand = rendererView(FIXTURE_BRAND, { imageMaxBytes: imageMaxBytes(FIXTURE_BRAND.drivers[0].create({})) });
