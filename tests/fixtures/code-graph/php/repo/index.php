<?php
require_once __DIR__ . '/lib/util.php';
include 'views/header.php';
require 'views/absent.php';

use App\Models\User;

// Templates are documented in docs/views.md
$config = 'config/app.ini';

function render(User $user): string
{
    return greet($user->name) . header_html();
}
