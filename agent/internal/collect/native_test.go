package collect

import (
	"context"
	"encoding/binary"
	"net"
	"testing"
)

// tcpRow is one row as GetExtendedTcpTable lays it out.
func tcpRow(address string, port uint16, pid uint32) []byte {
	ip := net.ParseIP(address)
	if v4 := ip.To4(); v4 != nil {
		row := make([]byte, tcp4RowSize)
		binary.LittleEndian.PutUint32(row, 2) // MIB_TCP_STATE_LISTEN
		copy(row[4:], v4)
		binary.BigEndian.PutUint16(row[8:], port)
		binary.LittleEndian.PutUint32(row[20:], pid)
		return row
	}
	row := make([]byte, tcp6RowSize)
	copy(row, ip)
	binary.BigEndian.PutUint16(row[20:], port)
	binary.LittleEndian.PutUint32(row[52:], pid)
	return row
}

func tcpRows(rows ...[]byte) []byte {
	table := binary.LittleEndian.AppendUint32(nil, uint32(len(rows)))
	for _, row := range rows {
		table = append(table, row...)
	}
	// The buffer is larger than what the call filled in.
	return append(table, make([]byte, 100)...)
}

func TestNativeCollectors(t *testing.T) {
	t.Run("[TC-PDAGENT-578] CPU is the difference of two samples, and a failed read is not measured", func(t *testing.T) {
		samples := []*cpuSample{{total: 1000, idle: 900}, {total: 2000, idle: 1650}, nil, {total: 3000, idle: 2150}}
		meter := NewCPUMeter(CPUMeterOptions{Load: func() (float64, bool) {
			t.Error("the load average was asked to stand in for a measurement")
			return 1, true
		}})
		meter.readUsage = nil
		meter.readTimes = func() *cpuSample {
			next := samples[0]
			samples = samples[1:]
			return next
		}
		want := []*int{nil, ptr(25), nil, ptr(50)}
		for i, expected := range want {
			got := meter.sample(context.Background())
			if (got == nil) != (expected == nil) || got != nil && *got != *expected {
				t.Fatalf("sample %d = %v, want %v", i, got, expected)
			}
		}
	})

	t.Run("[TC-PDAGENT-579] merges the IPv4 and IPv6 tables, and keeps a port whose process has no name", func(t *testing.T) {
		reading := tableReading(
			tcpRows(tcpRow("0.0.0.0", 445, 4), tcpRow("127.0.0.1", 5432, 700), tcpRow("127.0.0.1", 9000, 800)),
			tcpRows(tcpRow("::", 5432, 700), tcpRow("::1", 6379, 999)),
			map[uint32]string{4: "System", 700: "postgres.exe", 800: "node.exe"})
		type row struct {
			port     int
			process  string
			loopback bool
		}
		want := []row{{445, "System", false}, {5432, "postgres.exe", false}, {6379, "", true}, {9000, "node.exe", true}}
		if !reading.Supported || len(reading.Listeners) != len(want) {
			t.Fatalf("reading = %+v", reading)
		}
		for i, expected := range want {
			got := reading.Listeners[i]
			if got.Port != expected.port || got.Process != expected.process || got.LoopbackOnly != expected.loopback {
				t.Fatalf("row %d = %+v, want %+v", i, got, expected)
			}
		}
	})

	t.Run("[TC-PDAGENT-579] reads no further than the table goes", func(t *testing.T) {
		short := binary.LittleEndian.AppendUint32(nil, 4_000_000_000)
		short = append(short, tcpRow("0.0.0.0", 80, 1)...)
		short = append(short, 1, 2, 3)
		if rows := parseTCPTable(short, false); len(rows) != 1 || rows[0].port != 80 {
			t.Fatalf("rows = %+v", rows)
		}
		if rows := parseTCPTable([]byte{1, 0}, true); rows != nil {
			t.Fatalf("rows = %+v", rows)
		}
	})

	t.Run("[TC-PDAGENT-580] the list is unavailable only when neither table could be read", func(t *testing.T) {
		if reading := tableReading(nil, nil, nil); reading.Supported || reading.Listeners == nil {
			t.Fatalf("reading = %+v, want an empty list that says it was not read", reading)
		}
		if reading := tableReading(tcpRows(), nil, nil); !reading.Supported || len(reading.Listeners) != 0 {
			t.Fatalf("reading = %+v, want a read list with nothing in it", reading)
		}
	})
}
