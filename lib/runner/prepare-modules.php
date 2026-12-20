<?php
declare(strict_types=1);

use app\common\module\Dependencies;
use app\platform\infrastructure\module\ModuleLockResolver;
use app\platform\value\module\ModuleFrontendLayout;
use PeanutAdmin\Kernel\Module\ManifestLoader;

// Run in the consuming APP. Composer projection, pnpm, API generation and
// client adoption stay in the host's native dependency transaction.
$server = getcwd() . '/server';
require $server . '/vendor/autoload.php';
$app = new think\App($server);
$app->loadEnv($app->env->get('env_name', ''));
require_once $server . '/vendor/topthink/framework/src/helper.php';
$app->config->set(require $server . '/config/deployment.php', 'deployment');
if (env('APP_ENV') !== 'development' || env('APP_DEBUG') !== true) {
    exit(78);
}
try {
    $resolver = new ModuleLockResolver($server, '../modules.lock');
    $plan = json_decode(file_get_contents($server . '/../.peanut/upgrades/runner-plan.json'), true, 64, JSON_THROW_ON_ERROR);
    $clients = array_fill_keys($plan['frontend'], true);
    if (!in_array('developmentOnly', array_column((new ReflectionMethod(Dependencies::class, 'prepareRelease'))->getParameters(), 'name'), true)) {
        fwrite(STDERR, "MODULE_DEVELOPMENT_PREPARATION_UNAVAILABLE\n");
        exit(1);
    }
    $loader = new ManifestLoader();
    foreach (array_slice($argv, 1) as $package) {
        foreach ($resolver->require($package)->moduleRoots as $key => $root) {
            $manifest = $loader->load($root)->data;
            foreach (ModuleFrontendLayout::contributions($manifest['frontend'] ?? [], $key) as $entry) {
                $clients[explode('/', $entry['root'])[0]] = true;
            }
        }
    }
    (new Dependencies($server))->prepareRelease($resolver, array_keys($clients), developmentOnly: true, additionalPackages: $plan['composer']);
} catch (Throwable $error) {
    fwrite(STDERR, ($error->errorCode ?? get_class($error)) . PHP_EOL);
    exit(1);
}
