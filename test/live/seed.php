<?php
/**
 * Adds to the scratch FOG of FOGProject/fog-sdk what the live test needs
 * besides it: the subnetgroup and ldap plugins, and a token with few scopes. Prints
 * FOG_TOKEN_READONLY=<token>. It refuses to run anywhere else: only the
 * scratch image has the marker file.
 *
 * In the fog-sdk checkout, with W=ci/scratch-fog/.work and
 * N="$(cat $W/name)-web":
 *
 *   mkdir -p $W/web/lib/plugins
 *   git -C <fog-plugins checkout> archive <tag> subnetgroup ldap | tar x -C $W/web/lib/plugins
 *   chmod -R a+rX $W/web/lib/plugins
 *   podman cp <this file> $N:/usr/local/share/mcp-seed.php
 *   podman exec -u www-data $N php /usr/local/share/mcp-seed.php
 *
 * <tag> is the FOG_PLUGINS_VERSION in $W/web/src/Base/System.php.
 */

use FOG\Base\FOGBase;
use FOG\Items\APIToken;
use FOG\Items\Plugin;
use FOG\Items\User;

if ('cli' !== PHP_SAPI || !is_file('/etc/fog-scratch')) {
    fwrite(STDERR, "seed: this is not the scratch FOG container\n");
    exit(1);
}
ini_set('display_errors', 'stderr');
require '/var/www/html/fog/commons/base.inc.php';

$fail = function ($what) {
    fwrite(STDERR, "seed: $what\n");
    exit(1);
};

// The administrator is the acting user of every row, as in fog-sdk's seed.
$admin = (new User())->set('name', 'fog')->load('name');
$property = new ReflectionProperty(FOGBase::class, 'FOGUser');
$property->setAccessible(true);
$property->setValue(null, $admin);
$GLOBALS['currentUser'] = $admin;

FOGBase::setSetting('FOG_PLUGINSYS_ENABLED', '1');
(new Plugin())->getPlugins();
foreach (['subnetgroup', 'ldap'] as $name) {
    $plugin = (new Plugin())->set('name', $name)->load('name');
    if (!$plugin->isValid() || !$plugin->set('state', 1)->save() || !$plugin->installdb()) {
        $fail('the ' . $name . ' plugin did not install');
    }
    $plugin->set('installed', 1)->save();
}

$token = APIToken::generate($admin->get('id'), 'mcp-live-test', ['host.view', 'image.view']);
if (!is_string($token) || 0 !== strpos($token, APIToken::PREFIX)) {
    $fail('no API token');
}
fwrite(STDOUT, "FOG_TOKEN_READONLY=$token\n");
