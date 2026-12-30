#!/usr/bin/env node
import { runTerminal, exitWith } from '../lib/phoenician-chat-engine/terminal/run.js';
import { PHOENICIAN_BRAND } from '../src/brand.js';

exitWith(runTerminal({ brand: PHOENICIAN_BRAND, argv: process.argv.slice(2) }));
