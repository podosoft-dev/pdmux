//go:build !unix

package cli

// oNoFollow is nothing here: readNoFollow's check before the open is what refuses a link.
const oNoFollow = 0
