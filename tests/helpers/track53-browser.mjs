import { launchCdpBrowser } from './chrome-cdp-harness.mjs';
import { restForGpu } from './track50-cooldown.mjs';

const nativeGpu = process.argv.includes('--real-gpu');

export async function launchStudioBrowser() {
  if (nativeGpu) await restForGpu();
  return launchCdpBrowser(nativeGpu ? {nativeGpu} : {
    extraArgs: ['--use-angle=swiftshader', '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'],
  });
}

export async function releaseScene(browser) {
  // A live viewport keeps submitting frames even while the Node runner sleeps.
  await browser.navigate('about:blank', 150);
  if (nativeGpu) await restForGpu();
}
