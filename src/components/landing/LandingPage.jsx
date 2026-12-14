import AnimatedTileGrid from "./AnimatedTileGrid";
import styles from "./LandingPage.module.css";
import { getLatestPuzzleId, formatPuzzleId } from "../../utils/puzzleUtils";

function LandingPage({ onPlay }) {
	return (
		<div className={`${styles.landingPage} light-theme`}>
			<div className={styles.landingContent}>
				<AnimatedTileGrid />
				<h1 className={styles.landingTitle}>
					Slidem<span className={styles.titleEmoji}>😊</span>ji
				</h1>
				<p className={styles.landingSubtitle}>
					Unscramble the daily emoji
				</p>

				<button
					className={`btn btn-solid ${styles.playButton}`}
					onClick={onPlay}
				>
					Play
				</button>
			</div>

			<LandingFooter />

			<a
				className={styles.playlinBadge}
				href="https://playlin.io/game/slidemoji/"
				target="_blank"
				rel="noopener noreferrer"
			>
				<img
					src="https://cdn.playlin.io/creators/featured-dark.svg"
					alt="Slidemoji featured on Playlin"
					width="200"
				/>
			</a>
		</div>
	);
}

function LandingFooter() {
	const puzzleId = getLatestPuzzleId();
	const puzzleNumber = formatPuzzleId(puzzleId, { includeHash: false });

	// Get current date formatted as "February 23, 2026"
	const currentDate = new Date().toLocaleDateString("en-US", {
		month: "long",
		day: "numeric",
		year: "numeric",
	});

	return (
		<footer className={styles.landingFooter}>
			<div className={styles.footerDate}>{currentDate}</div>
			<div className={styles.footerPuzzleNumber}>No. {puzzleNumber}</div>
			<a
				className={styles.portfolioLink}
				href="https://niknathwani.com"
				target="_blank"
				rel="noopener noreferrer"
			>
				niknathwani.com
			</a>
		</footer>
	);
}

export default LandingPage;
