// Tests must never read or write the real Kova AI settings of this PC (%ProgramData%\Fibe\kova-ai).
const os = require('os');
const path = require('path');
process.env.KOVA_AI_DIR = path.join(os.tmpdir(), `kova-ai-tests-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
