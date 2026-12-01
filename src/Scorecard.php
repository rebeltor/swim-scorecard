<?php
declare(strict_types=1);

/**
 * The scorecard document and the changes people can make to it.
 *
 * Each event stores one value per place, in finishing order:
 *   'H' first team (JD by default), 'A' second team (Opp by default),
 *   'T' Tie, 'DQ' disqualified, '' not entered.
 * "splits" holds, for a tie that starts at a given place, how many of the tied
 * swimmers were Home. Points are worked out in the browser (assets/js/scoring.js).
 *
 * "editKey" is the secret in the scorer link. Anyone who has it can enter places;
 * everyone else can only watch. It is never sent to people who don't have it.
 * "teams" holds the two team names and colors, "limits" how many from each team can
 * score per event, and "locked" stops all changes until the organizer who created
 * the scorecard ("createdBy") unlocks it.
 *
 * "applied" lists the ids of the most recent changes, so a change a phone sends again
 * after a dropped connection is recognized and not applied a second time.
 *
 * "alts" holds, for a place where scorers entered different results, the other results that
 * were entered. The place keeps the first result received and stays flagged until a scorer
 * who can see every result picks one (see mergePlace).
 */
final class Scorecard
{
    public const MAX_EVENTS = 30;
    public const MAX_PLACES = 12;
    public const POINT_ROWS = 8;
    public const MAX_CHANGES = 50;
    public const APPLIED_MEMORY = 1500;

    private const VALUES = ['', 'H', 'A', 'T', 'DQ'];

    private const DEFAULT_EVENTS = [
        ['200 Medley Relay', true],
        ['200 Free', false],
        ['200 IM', false],
        ['50 Free', false],
        ['Diving', false],
        ['100 Fly', false],
        ['100 Free', false],
        ['500 Free', false],
        ['200 Free Relay', true],
        ['100 Back', false],
        ['100 Breast', false],
        ['400 Free Relay', true],
    ];

    private const DEFAULT_POINTS = [
        'individual' => [6, 4, 3, 2, 1, 0, 0, 0],
        'relay' => [8, 4, 2, 0, 0, 0, 0, 0],
    ];

    public static function create(string $id, mixed $name, string $editKey, string $createdBy, array $config): array
    {
        $now = time();
        $events = [];
        foreach (self::DEFAULT_EVENTS as $i => [$eventName, $relay]) {
            $events[] = self::newEvent('e' . ($i + 1), $eventName, $relay);
        }
        return self::normalize(self::withDefaults([
            'id' => $id,
            'name' => self::cleanText($name, 60, 'scorecard name'),
            'editKey' => $editKey,
            'createdBy' => strtolower($createdBy),
            'version' => 1,
            'created' => $now,
            'updated' => $now,
            'locked' => false,
            'points' => self::DEFAULT_POINTS,
            'events' => $events,
        ], $config));
    }

    /**
     * Fills in team names, colors and scorer limits for scorecards that don't have them yet.
     */
    public static function withDefaults(array $card, array $config): array
    {
        if (!isset($card['teams']) || !is_array($card['teams']) || count($card['teams']) !== 2) {
            $names = (array) ($config['team_names'] ?? []);
            $colors = (array) ($config['team_colors'] ?? []);
            $fallback = [['JD', '#C8102E'], ['Opp', '#F58220']];
            $card['teams'] = [];
            for ($i = 0; $i < 2; $i++) {
                $name = is_string($names[$i] ?? null) && trim($names[$i]) !== '' ? trim($names[$i]) : $fallback[$i][0];
                $color = is_string($colors[$i] ?? null) && preg_match('/^#[0-9a-fA-F]{6}$/', $colors[$i]) === 1 ? strtoupper($colors[$i]) : $fallback[$i][1];
                $card['teams'][] = ['name' => self::shorten($name, 10), 'color' => $color];
            }
        }
        if (!isset($card['limits']) || !is_array($card['limits'])) {
            $limits = (array) ($config['scorers_per_team'] ?? []);
            $card['limits'] = [
                'individual' => max(0, min(self::MAX_PLACES, (int) ($limits['individual'] ?? 3))),
                'relay' => max(0, min(self::MAX_PLACES, (int) ($limits['relay'] ?? 2))),
            ];
        }
        $card['locked'] = ($card['locked'] ?? false) === true;
        return $card;
    }

    /** Locks or unlocks the scorecard. Who may do this is checked in api.php. */
    public static function setLocked(array $card, bool $locked): array
    {
        $card['locked'] = $locked;
        $card['lockedAt'] = $locked ? time() : null;
        $card['version'] = (int) ($card['version'] ?? 0) + 1;
        $card['updated'] = time();
        return self::normalize($card);
    }

    /**
     * Applies a batch of changes in order and reports what happened to each one.
     *
     * Phones give every change an id ("cid") when it is made and keep it until the server
     * confirms it. A change whose id was already applied is skipped, so a phone that sends
     * a change again after a dropped connection never applies it twice, and never puts back
     * a value someone else has changed since. A change that can't be applied (for example,
     * its event was removed) is skipped and reported, and the rest of the batch still goes in.
     *
     * "conflicts" lists the changes whose result differed from one another scorer had already
     * entered for the same place. Those places are flagged for a scorer to check.
     *
     * Returns [card, ['applied' => cids, 'duplicate' => cids, 'skipped' => [[cid, error], ...],
     * 'conflicts' => cids]].
     */
    public static function applyChanges(array $card, mixed $changes): array
    {
        if (!is_array($changes) || !array_is_list($changes) || $changes === [] || count($changes) > self::MAX_CHANGES) {
            throw new ApiError(400, 'Send between 1 and ' . self::MAX_CHANGES . ' changes at a time.');
        }
        $applied = array_values(array_filter((array) ($card['applied'] ?? []), 'is_string'));
        $seen = array_flip($applied);
        $results = ['applied' => [], 'duplicate' => [], 'skipped' => [], 'conflicts' => []];
        $changed = false;
        foreach ($changes as $change) {
            $cid = is_array($change) ? self::changeId($change['cid'] ?? null) : null;
            if ($cid !== null && isset($seen[$cid])) {
                $results['duplicate'][] = $cid;
                continue;
            }
            try {
                if (!is_array($change)) {
                    throw new ApiError(400, 'Each change must be an object.');
                }
                $collided = false;
                $card = self::applyChange($card, $change, $collided);
            } catch (ApiError $e) {
                if ($e->status >= 500) {
                    throw $e;
                }
                $results['skipped'][] = ['cid' => $cid ?? '', 'error' => $e->getMessage()];
                continue;
            }
            $changed = true;
            if ($cid !== null) {
                $seen[$cid] = true;
                $applied[] = $cid;
                $results['applied'][] = $cid;
                if ($collided) {
                    $results['conflicts'][] = $cid;
                }
            }
        }
        $card['applied'] = array_slice($applied, -self::APPLIED_MEMORY);
        if ($changed) {
            $card['version'] = (int) ($card['version'] ?? 0) + 1;
            $card['updated'] = time();
        }
        return [self::normalize($card), $results];
    }

    private static function changeId(mixed $cid): ?string
    {
        return is_string($cid) && preg_match('/^[A-Za-z0-9_-]{8,40}$/', $cid) === 1 ? $cid : null;
    }

    /**
     * Makes sure "splits" and "alts" are written as JSON objects even when they are empty.
     */
    public static function normalize(array $card): array
    {
        foreach ($card['events'] as &$event) {
            $event['places'] = array_values($event['places']);
            $event['splits'] = (object) ($event['splits'] ?? []);
            $event['alts'] = (object) self::altsOf($event);
        }
        unset($event);
        return $card;
    }

    /**
     * The scorecard as sent to a browser. The scorer key is only included for people
     * who can already edit, so the scorer link can be shared from the app.
     */
    public static function forOutput(array $card, bool $isScorer, bool $canLock): array
    {
        $card = self::normalize($card);
        if (!$isScorer) {
            unset($card['editKey']);
        }
        unset($card['createdBy'], $card['applied']);
        $card['isScorer'] = $isScorer;
        $card['canEdit'] = $isScorer && !$card['locked'];
        $card['canLock'] = $canLock;
        return $card;
    }

    /**
     * Applies one change. $collided is set to true when the change entered a result for a
     * place that differs from one another scorer had already entered there.
     */
    private static function applyChange(array $card, array $change, bool &$collided): array
    {
        switch ($change['op'] ?? null) {
            case 'set':
                $i = self::eventIndex($card, $change);
                $event = $card['events'][$i];
                $count = count($event['places']);
                $slot = self::int($change['slot'] ?? null, 0, min($count, self::MAX_PLACES - 1), 'place');
                $value = self::placeValue($change['value'] ?? null);
                $was = array_key_exists('was', $change) && $change['was'] !== null ? self::placeValue($change['was']) : null;
                $knew = self::placeValues($change['knew'] ?? []);
                if ($slot === $count) {
                    $event['places'][] = '';
                }
                $alts = self::altsOf($event);
                [$event['places'][$slot], $left, $collided] = self::mergePlace($event['places'][$slot], $alts[$slot] ?? [], $value, $was, $knew);
                unset($alts[$slot]);
                if ($left !== []) {
                    $alts[$slot] = $left;
                }
                $event['alts'] = $alts;
                $card['events'][$i] = $event;
                return $card;

            case 'split':
                $i = self::eventIndex($card, $change);
                $slot = self::int($change['slot'] ?? null, 0, count($card['events'][$i]['places']) - 1, 'place');
                $splits = (array) ($card['events'][$i]['splits'] ?? []);
                if (($change['home'] ?? null) === null) {
                    unset($splits[$slot]);
                } else {
                    $splits[$slot] = self::int($change['home'], 0, self::MAX_PLACES, 'tie choice');
                }
                $card['events'][$i]['splits'] = $splits;
                return $card;

            case 'slots':
                $i = self::eventIndex($card, $change);
                $count = self::int($change['count'] ?? null, 1, self::MAX_PLACES, 'number of places');
                $places = $card['events'][$i]['places'];
                if ($count < count($places)) {
                    $alts = self::altsOf($card['events'][$i]);
                    for ($slot = $count; $slot < count($places); $slot++) {
                        if ($places[$slot] !== '' || isset($alts[$slot])) {
                            throw new ApiError(409, 'Clear the last place before removing it.');
                        }
                    }
                    $places = array_slice($places, 0, $count);
                } else {
                    $places = array_pad($places, $count, '');
                }
                $card['events'][$i]['places'] = $places;
                return $card;

            case 'clear':
                $i = self::eventIndex($card, $change);
                $event = $card['events'][$i];
                if (!array_key_exists('was', $change) || $change['was'] === null) {
                    // Older copies of the app don't say what they showed. Their Clear empties the event, as it always did.
                    $event['places'] = array_fill(0, count($event['places']), '');
                    $event['splits'] = [];
                    $event['alts'] = [];
                    $card['events'][$i] = $event;
                    return $card;
                }
                // Each place is emptied by the same rule as a single entry, so Clear removes what
                // the phone was showing and leaves a result it never showed.
                $was = self::placeValues($change['was']);
                $knew = $change['knew'] ?? [];
                if (!is_array($knew) || count($knew) > self::MAX_PLACES) {
                    throw new ApiError(400, 'That change is not valid.');
                }
                $alts = self::altsOf($event);
                foreach ($event['places'] as $slot => $kept) {
                    [$event['places'][$slot], $left] = self::mergePlace($kept, $alts[$slot] ?? [], '', $was[$slot] ?? '', self::placeValues($knew[$slot] ?? []));
                    unset($alts[$slot]);
                    if ($left !== []) {
                        $alts[$slot] = $left;
                    }
                }
                $event['alts'] = $alts;
                // A tie's "who tied" choice goes when its place does.
                $splits = (array) ($event['splits'] ?? []);
                foreach (array_keys($splits) as $slot) {
                    if (($event['places'][$slot] ?? '') !== 'T') {
                        unset($splits[$slot]);
                    }
                }
                $event['splits'] = $splits;
                $card['events'][$i] = $event;
                return $card;

            case 'rename':
                $card['name'] = self::cleanText($change['name'] ?? null, 60, 'scorecard name');
                return $card;

            case 'points':
                $card['points'] = [
                    'individual' => self::pointList($change['individual'] ?? null),
                    'relay' => self::pointList($change['relay'] ?? null),
                ];
                return $card;

            case 'events':
                $card['events'] = self::rebuildEvents($card['events'], $change['events'] ?? null);
                return $card;

            case 'teams':
                $teams = $change['teams'] ?? null;
                if (!is_array($teams) || !array_is_list($teams) || count($teams) !== 2) {
                    throw new ApiError(400, 'Send both teams.');
                }
                $card['teams'] = [];
                foreach ($teams as $team) {
                    $color = is_array($team) ? ($team['color'] ?? null) : null;
                    if (!is_string($color) || preg_match('/^#[0-9a-fA-F]{6}$/', $color) !== 1) {
                        throw new ApiError(400, 'Team colors must look like #C8102E.');
                    }
                    $card['teams'][] = [
                        'name' => self::cleanText($team['name'] ?? null, 10, 'team name'),
                        'color' => strtoupper($color),
                    ];
                }
                return $card;

            case 'limits':
                $card['limits'] = [
                    'individual' => self::int($change['individual'] ?? null, 0, self::MAX_PLACES, 'number of scorers'),
                    'relay' => self::int($change['relay'] ?? null, 0, self::MAX_PLACES, 'number of scoring relays'),
                ];
                return $card;
        }
        throw new ApiError(400, 'Unknown change.');
    }

    /**
     * Decides what happens to one place when a phone changes it.
     *
     * $kept is the result on the scorecard and $alts the other results entered for the place
     * that a scorer still has to check. $value is what the phone entered, $was the result it
     * was showing for the place just before, and $knew the other results it was showing as
     * waiting. Two phones can be out of touch for a while (no connection, or the few seconds
     * between refreshes), so $was can be out of date.
     *
     * - The phone was showing the current result and every waiting one: its entry stands and
     *   settles the place.
     * - The phone was showing the current result but not every waiting one: its entry replaces
     *   the result on the scorecard, and the results it hadn't shown keep waiting.
     * - The phone was showing an older result, so someone else changed the place in the
     *   meantime: the result on the scorecard stays, and a different entry from the phone
     *   waits with the others.
     *
     * So a result is never replaced by a phone that wasn't showing it. An empty place is not
     * a result: emptying a place never waits as an alternative, and an entry for a place
     * that is empty on the scorecard always goes in.
     *
     * Returns [kept, alts, collided]. "collided" is true when the phone's entry is waiting
     * and is not the result on the scorecard.
     */
    private static function mergePlace(string $kept, array $alts, string $value, ?string $was, array $knew): array
    {
        $without = static fn (array $list, string $drop): array => array_values(array_filter($list, static fn ($v) => $v !== $drop));
        $collided = false;
        if ($was === null) {
            // Older copies of the app don't say what they showed. Their entry applies as it always did.
            $kept = $value;
            $alts = $without($alts, $value);
        } elseif ($was === $kept) {
            $alts = array_diff($alts, $knew) === [] ? [] : $without($alts, $value);
            $kept = $value;
        } else {
            // If the result the phone was showing is itself waiting, the phone is changing its own earlier entry.
            $alts = $without($alts, $was);
            if ($value !== '' && $kept === '') {
                $kept = $value;
            } elseif ($value !== '' && $value !== $kept) {
                if (!in_array($value, $alts, true)) {
                    $alts[] = $value;
                }
                $collided = true;
            }
        }
        if ($kept === '' && $alts !== []) {
            // The place was emptied by a phone that wasn't showing every result. The oldest one left takes it.
            $kept = array_shift($alts);
        }
        return [$kept, $alts, $collided];
    }

    /** The other results waiting to be checked, by place: [place => [value, ...]]. */
    private static function altsOf(array $event): array
    {
        $alts = [];
        $count = count($event['places']);
        foreach ((array) ($event['alts'] ?? []) as $slot => $list) {
            if (!is_int($slot) && !(is_string($slot) && ctype_digit($slot))) {
                continue;
            }
            $slot = (int) $slot;
            if ($slot >= $count || !is_array($list)) {
                continue;
            }
            $kept = $event['places'][$slot];
            $clean = [];
            foreach ($list as $value) {
                if (is_string($value) && $value !== '' && in_array($value, self::VALUES, true) && $value !== $kept && !in_array($value, $clean, true)) {
                    $clean[] = $value;
                }
            }
            if ($clean !== []) {
                $alts[$slot] = $clean;
            }
        }
        return $alts;
    }

    private static function placeValue(mixed $value): string
    {
        if (!is_string($value) || !in_array($value, self::VALUES, true)) {
            throw new ApiError(400, 'A place can only be a team, Tie, DQ or empty.');
        }
        return $value;
    }

    private static function placeValues(mixed $list): array
    {
        if (!is_array($list) || count($list) > self::MAX_PLACES) {
            throw new ApiError(400, 'That change is not valid.');
        }
        return array_map([self::class, 'placeValue'], $list);
    }

    private static function newEvent(string $id, string $name, bool $relay): array
    {
        return [
            'id' => $id,
            'name' => $name,
            'relay' => $relay,
            'places' => array_fill(0, $relay ? 4 : 6, ''),
            'splits' => [],
            'alts' => [],
        ];
    }

    /**
     * Replaces the event list. Events that keep their id keep their places.
     */
    private static function rebuildEvents(array $current, mixed $list): array
    {
        if (!is_array($list) || !array_is_list($list) || $list === [] || count($list) > self::MAX_EVENTS) {
            throw new ApiError(400, 'A scorecard needs between 1 and ' . self::MAX_EVENTS . ' events.');
        }
        $existing = [];
        foreach ($current as $event) {
            $existing[$event['id']] = $event;
        }
        $result = [];
        $used = [];
        foreach ($list as $item) {
            if (!is_array($item)) {
                throw new ApiError(400, 'Each event must be an object.');
            }
            $name = self::cleanText($item['name'] ?? null, 40, 'event name');
            $relay = ($item['relay'] ?? false) === true;
            $id = is_string($item['id'] ?? null) ? $item['id'] : '';
            if ($id === '' || preg_match('/^[A-Za-z0-9_-]{1,16}$/', $id) !== 1 || isset($used[$id])) {
                $id = self::freshEventId($existing, $used);
            }
            if (isset($existing[$id])) {
                $event = $existing[$id];
                $event['name'] = $name;
                $event['relay'] = $relay;
            } else {
                $event = self::newEvent($id, $name, $relay);
            }
            $used[$id] = true;
            $result[] = $event;
        }
        return $result;
    }

    private static function freshEventId(array $existing, array $used): string
    {
        do {
            $id = 'e' . bin2hex(random_bytes(4));
        } while (isset($existing[$id]) || isset($used[$id]));
        return $id;
    }

    private static function pointList(mixed $list): array
    {
        if (!is_array($list) || !array_is_list($list) || count($list) > self::POINT_ROWS) {
            throw new ApiError(400, 'Points must be a list of up to ' . self::POINT_ROWS . ' numbers.');
        }
        $result = [];
        foreach ($list as $value) {
            if ($value === null || $value === '') {
                $result[] = 0;
                continue;
            }
            if (!is_int($value) && !is_float($value) && !(is_string($value) && is_numeric($value))) {
                throw new ApiError(400, 'Points must be numbers.');
            }
            $number = round((float) $value, 2);
            if ($number < 0 || $number > 100) {
                throw new ApiError(400, 'Points must be between 0 and 100.');
            }
            $result[] = floor($number) === $number ? (int) $number : $number;
        }
        return array_pad($result, self::POINT_ROWS, 0);
    }

    private static function eventIndex(array $card, array $change): int
    {
        $id = $change['event'] ?? null;
        foreach ($card['events'] as $i => $event) {
            if ($event['id'] === $id) {
                return $i;
            }
        }
        throw new ApiError(409, 'That event was removed from the scorecard.');
    }

    private static function int(mixed $value, int $min, int $max, string $label): int
    {
        if (is_string($value) && preg_match('/^-?\d+$/', $value) === 1) {
            $value = (int) $value;
        }
        if (!is_int($value) || $value < $min || $value > $max) {
            throw new ApiError(400, "That $label is out of range.");
        }
        return $value;
    }

    private static function shorten(string $value, int $max): string
    {
        preg_match_all('/./su', $value, $chars);
        return implode('', array_slice($chars[0], 0, $max));
    }

    private static function cleanText(mixed $value, int $max, string $label): string
    {
        if (!is_string($value) || preg_match('//u', $value) !== 1) {
            throw new ApiError(400, "The $label must be text.");
        }
        $value = preg_replace('/[\x00-\x1F\x7F]+/u', ' ', $value);
        $value = trim((string) preg_replace('/\s+/u', ' ', (string) $value));
        if ($value === '') {
            throw new ApiError(400, "Enter a $label.");
        }
        if (preg_match_all('/./su', $value) > $max) {
            throw new ApiError(400, "Keep the $label to $max characters or fewer.");
        }
        return $value;
    }
}
