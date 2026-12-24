package collect

import (
	"encoding/binary"
	"net"
)

// The tables GetExtendedTcpTable fills in, read as bytes so that the reading is tested on
// every platform. Each starts with a row count of four bytes.
//
//	IPv4 row, 24 bytes: state, local address, local port, remote address, remote port, pid
//	IPv6 row, 56 bytes: local address (16), scope, local port, remote address (16), scope,
//	                    remote port, state, pid
//
// Addresses and ports are in network order; a port is the first two of its four bytes.
const (
	tcp4RowSize = 24
	tcp6RowSize = 56
)

type tcpListener struct {
	port     int
	pid      uint32
	loopback bool
}

// parseTCPTable reads the rows that are there, whatever the count says.
func parseTCPTable(table []byte, ipv6 bool) []tcpListener {
	if len(table) < 4 {
		return nil
	}
	size, address, length, port, pid := tcp4RowSize, 4, net.IPv4len, 8, 20
	if ipv6 {
		size, address, length, port, pid = tcp6RowSize, 0, net.IPv6len, 20, 52
	}
	count := int64(binary.LittleEndian.Uint32(table))
	rows := table[4:]
	count = min(count, int64(len(rows)/size))
	out := make([]tcpListener, 0, count)
	for i := range int(count) {
		row := rows[i*size:]
		out = append(out, tcpListener{
			port:     int(binary.BigEndian.Uint16(row[port:])),
			pid:      binary.LittleEndian.Uint32(row[pid:]),
			loopback: net.IP(row[address : address+length]).IsLoopback(),
		})
	}
	return out
}

// tableReading puts both tables in one list. A process that cannot be named leaves its
// port without a name. One table that cannot be read costs its own ports only, as one
// /proc/net file does on Linux.
func tableReading(ipv4, ipv6 []byte, names map[uint32]string) ListenerReading {
	acc := newListenerAccumulator()
	for _, listener := range append(parseTCPTable(ipv4, false), parseTCPTable(ipv6, true)...) {
		acc.add(listener.port, names[listener.pid], listener.loopback)
	}
	listeners, dropped := acc.result()
	return ListenerReading{Listeners: listeners, Supported: ipv4 != nil || ipv6 != nil, Dropped: dropped}
}
