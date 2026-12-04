#!/bin/sh
# fallow dead-code, with the usual fix for its most common finding.
fallow dead-code && exit 0
echo "A new script, probe or worker entry point reported unused? Add it to entry in .fallowrc.json."
exit 1
