# Show the available repository tasks.
default:
    @just --list

# Preview package contents and run every release gate without publishing.
release-dry-run:
    mise run publish:dry-run

# Run every release gate and publish the current version to npm.
release:
    mise run publish
