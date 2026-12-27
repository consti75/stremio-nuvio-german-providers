#!/usr/bin/env node
// node build.js [provider...] [--minify]  ->  src/<id>/index.js bundled to providers/<id>.js
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const minify = args.includes('--minify');
const srcDir = path.join(__dirname, 'src');
const ids = args.filter(a => !a.startsWith('-'));
const providers = ids.length ? ids : fs.readdirSync(srcDir).filter(d => fs.existsSync(path.join(srcDir, d, 'index.js')));

let failed = 0;
for (const id of providers) {
    try {
        esbuild.buildSync({
            entryPoints: [path.join(srcDir, id, 'index.js')],
            outfile: path.join(__dirname, 'providers', `${id}.js`),
            bundle: true,
            format: 'cjs',
            platform: 'neutral',
            target: 'es2016', // async/await -> generators for Nuvio's JS engines
            external: ['cheerio', 'crypto-js'],
            minify,
            logLevel: 'error',
        });
        console.log(`ok   ${id}`);
    } catch (e) {
        failed++;
        console.error(`FAIL ${id}: ${e.message}`);
    }
}

const { PROVIDER_MATRIX } = require('./lib/providers');
for (const id of Object.keys(PROVIDER_MATRIX)) {
    const file = path.join(__dirname, 'providers', `${id}.js`);
    if (!fs.existsSync(file)) { failed++; console.error(`FAIL providers: providers/${id}.js missing`); }
}
process.exitCode = failed ? 1 : 0;
