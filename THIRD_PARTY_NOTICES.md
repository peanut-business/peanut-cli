# Peanut CLI third-party notices

The CLI's package manifest declares no third-party npm dependencies or bundled
dependencies. The published tarball contains CLI source, the declared recipes,
documentation, and the applicable license and notice files. Node.js built-ins
are supplied by the user's Node.js runtime rather than bundled by this package.

The CLI invokes separately installed tools (such as Git, PHP, Composer, Python,
Node.js, npm and pnpm) and may download independently distributed Peanut
templates, modules, and dependencies. Those tools and artifacts are not bundled
or relicensed by the CLI; their own license and notice terms apply. Recipe
installation does not change the rights in the consuming application's code.

The public release workflow verifies the absence of declared third-party npm
dependencies, verifies the fixed archive contents, and emits an SPDX package
inventory with the CLI release. If dependencies or third-party material are
introduced, update this notice and the corresponding release verification
before redistribution.
