/** `node --import` this in a Portler run of the test suite, so it accepts what the fixtures sign (pgp.ts). */
import { trustTestKey } from '../../src/runtime/pgp.ts';
import { TEST_KEY } from './pgp.ts';

trustTestKey(TEST_KEY);
