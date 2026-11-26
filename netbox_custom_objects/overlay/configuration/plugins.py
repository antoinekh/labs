from os import environ

from netbox_branching.utilities import DynamicSchemaDict

# netbox_branching must stay last.
PLUGINS = [
    'netbox_custom_objects',
    'netbox_branching',
]

# Branching needs its own DATABASES wrapper, so this file restates the netbox-docker database settings.
DATABASES = DynamicSchemaDict({
    'default': {
        'ENGINE': 'django.db.backends.postgresql',
        'NAME': environ.get('DB_NAME', 'netbox'),
        'USER': environ.get('DB_USER', ''),
        'PASSWORD': environ.get('DB_PASSWORD', ''),
        'HOST': environ.get('DB_HOST', 'localhost'),
        'PORT': environ.get('DB_PORT', ''),
        'CONN_MAX_AGE': 300,
    }
})

DATABASE_ROUTERS = [
    'netbox_branching.database.BranchAwareRouter',
]
