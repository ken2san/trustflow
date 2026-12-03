# R1 only: a TCP relay in a container (postgres:17 has perl), published on
# 127.0.0.1:54399, so the CLI on the Mac and psql in a container reach the
# local DB through the same address. `docker pause` on it is a silent network
# drop for both.
# Usage: perl tcp-relay.pl LISTEN_PORT TARGET_HOST TARGET_PORT
use strict;
use warnings;
use IO::Socket::INET;
use IO::Select;

my ($listen_port, $target_host, $target_port) = @ARGV;
my $server = IO::Socket::INET->new(LocalAddr => '0.0.0.0', LocalPort => $listen_port,
  Listen => 64, ReuseAddr => 1) or die "listen: $!";
$SIG{CHLD} = 'IGNORE';
while (my $client = $server->accept) {
  my $pid = fork;
  die "fork: $!" unless defined $pid;
  if ($pid) { close $client; next; }
  close $server;
  my $upstream = IO::Socket::INET->new(PeerAddr => $target_host, PeerPort => $target_port) or exit 1;
  my $select = IO::Select->new($client, $upstream);
  PIPE: while (my @ready = $select->can_read) {
    for my $from (@ready) {
      my $n = sysread($from, my $buf, 65536);
      last PIPE unless $n;
      my $to = $from == $client ? $upstream : $client;
      my $off = 0;
      while ($off < $n) {
        my $w = syswrite($to, $buf, $n - $off, $off);
        last PIPE unless defined $w;
        $off += $w;
      }
    }
  }
  exit 0;
}
